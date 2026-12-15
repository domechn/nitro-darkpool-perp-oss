# Architecture

How DarkPool Perp keeps an order book private while settling on a public chain. The byte-level interface (wire protocol, EIP-712 types, blob format, test vectors) is in [app/CONTRACT.md](../app/CONTRACT.md); this page explains how the parts fit together.

- [Components and trust boundaries](#components-and-trust-boundaries)
- [Order flow](#order-flow)
- [Batch settlement](#batch-settlement)
- [Keys: who holds what](#keys-who-holds-what)
- [Enclave master secret (KMS)](#enclave-master-secret-kms)
- [State persistence](#state-persistence)
- [What the chain shows](#what-the-chain-shows)
- [Demo trust shortcuts](#demo-trust-shortcuts)

## Components and trust boundaries

```mermaid
flowchart LR
  subgraph Browser[Browser, trusted by its user]
    W[Wallet]
    C[Client lib<br/>session key, view key]
  end
  subgraph AWS[AWS account of the operator]
    ALB[ALB + AWS WAF<br/>IP allowlist]
    subgraph EC2[EC2 parent instance, untrusted]
      H[Host<br/>Node.js]
      MM[Market maker]
      VP[vsock-proxy<br/>KMS endpoint only]
    end
    E[Nitro Enclave<br/>Go engine, trusted]
    KMS[AWS KMS]
    S3[(S3 sealed snapshots)]
    SSM[(SSM: sealed master secret,<br/>PCR0 allowlist)]
  end
  subgraph Chain[opBNB testnet]
    V[Vault]
    R[EnclaveRegistry]
    U[MockUSDT]
  end
  C -- ECIES envelopes --> ALB --> H
  H -- "vsock (socat)" --> E
  E -- TLS + SigV4 via vsock --> VP --> KMS
  H --> S3
  H --> SSM
  H -- settleBatch, relayer pays gas --> V
  V -- isEnclave --> R
  W -- approve / deposit --> V
  MM --> H
```

| Component | Path | Trusted? | Role |
|---|---|---|---|
| Enclave | `app/enclave` | Yes, by attestation | Order book, matching, isolated margin, liquidation, Merkle tree, batches. Holds every private key of the pool. |
| Host | `app/host` | No | Relays ciphertext, feeds the index price, forwards deposits, stores sealed snapshots, submits batches, serves the frontend, runs the faucet and the K-line API. |
| Market maker | `app/mm` | No | Simulated liquidity: quotes around the index price through the same encrypted path as any trader. |
| Contracts | `app/contracts` | Code is public | `Vault` holds funds and accepts only batches signed by a registered enclave. `EnclaveRegistry` maps signer to PCR0. `MockUSDT` is the test token. |
| Client lib | `app/client` | Runs in the user's browser | ECIES, EIP-712, session keys, view key, Merkle proofs, blob parsing. Shared by the frontend, host, market maker and e2e scripts. |
| Frontend | `app/frontend` | Served by the host | Static page; all third-party JS is vendored (no CDN). |
| Infra | `infra` | Operator | AWS CDK stack: VPC, EC2 with Nitro Enclaves, ALB, WAF, KMS key, S3 bucket, Secrets Manager. |

The host is treated as hostile: it sees only ciphertext and signed outputs, and it cannot forge a batch because the Vault checks the enclave signature against the Registry.

## Order flow

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant H as Host (untrusted)
  participant E as Enclave
  participant V as Vault (chain)
  B->>B: Order signed by session key (EIP-712), with the wallet's Authorize
  B->>B: ECIES-encrypt to the enclave X25519 key
  B->>H: POST /api/submit {envelope}
  H->>E: submit (ciphertext only)
  E->>E: decrypt, check signatures, expiry, revocation, nonce
  E->>E: match against the hidden book, update margin
  E-->>H: receipts encrypted to the trader's view key, signed
  B->>H: GET /api/mailbox/:trader
  H-->>B: ciphertext receipts
  B->>B: decrypt and check the enclave signature
  Note over E,V: every 15 s, when state changed
  E-->>H: batch {newRoot, blob, withdrawals, sig, sealed snapshot}
  H->>H: store the snapshot (S3, local cache)
  H->>V: settleBatch(...)
  V->>V: ecrecover, isEnclave, prevRoot chain, keccak(blob) == blobHash
  V-->>B: withdrawals paid
```

One wallet signature per 24 h: on Connect the browser creates a secp256k1 session key, and the wallet signs one EIP-712 `Authorize(trader, session, expiry)`. Orders, cancels, account queries, position close and withdraw requests are then signed by the session key. The enclave accepts a session signature only if the authorization recovers to the trader, the expiry is at most 7 days ahead, the session is not revoked, and the per-trader nonce is strictly greater than the last one. Only on-chain transactions (`approve`, `deposit`) open the wallet.

## Batch settlement

A batch is built every 15 s when state changed or at least one receipt is pending. It contains:

- `newRoot`: the root of a Merkle tree over all accounts, each leaf `keccak256(abi.encode(trader, balance, pos, entry, salt))` with a per-account secret salt.
- `blob`: one encrypted entry per changed account and one per order event (ack, fill, cancel, reject, withdraw, revoke, liquidation). Each entry is tagged with a per-batch ECDH tag that only the trader and the enclave can compute, so entries cannot be linked to an address or to each other.
- `withdrawals`: `(user, amount)` pairs the Vault pays out.
- The enclave signature over chain id, vault, batch id, both roots, `keccak256(blob)`, deposits processed and withdrawals.

The relayer only pays gas. A trader checks their own state without trusting the host: read the `settleBatch` calldata from any RPC, find their entries by tag, decrypt them with the view key, recompute the leaf and verify the Merkle proof against `Vault.stateRoot`.

## Keys: who holds what

| Key | Created | Stored | Used for |
|---|---|---|---|
| Enclave master secret (32 bytes) | KMS `GenerateDataKey`, plaintext only inside the enclave | SSM SecureString `/nitro-darkpool/ms-ciphertext` (KMS ciphertext) | HKDF source of the four keys below |
| Enclave signer (secp256k1) | HKDF `darkpool-signer-v1` | Enclave memory | Signs batches, receipts, liquidity bands, RFQ answers; registered in `EnclaveRegistry` |
| Enclave encryption key (X25519) | HKDF `darkpool-x25519-v1` | Enclave memory | Decrypts envelopes; ECDH for blob tags |
| Account salt secret | HKDF `darkpool-salt-v1` | Enclave memory | Per-account Merkle salts |
| State key (AES-256) | HKDF `darkpool-state-v1` | Enclave memory | Seals state snapshots |
| Trader wallet | User | Wallet | `approve`, `deposit`, the `Authorize` and `ViewKey` signatures |
| Session key (secp256k1) | Browser | `localStorage`, unencrypted, 24 h | Signs orders, cancels, queries, withdraw requests |
| View key (X25519) | HKDF over the wallet's EIP-712 `ViewKey(trader, version)` signature | `localStorage` cache; re-derivable on any browser | Decrypts receipts and the trader's on-chain blob entries |
| Relayer key | Secrets Manager (or `RELAYER_SECRET_ARN`) | `/etc/darkpool/host.env`, mode 0600 | Pays gas for `settleBatch` and the faucet |
| Market maker key | Secrets Manager | `/etc/darkpool/mm.env`, mode 0600 | Market maker deposits and orders |
| Contract owner | Operator | `~/.nitro-darkpool/` on the operator's machine | Registers and revokes enclave signers, `resetEpoch` |

## Enclave master secret (KMS)

1. On first start the enclave calls KMS `GenerateDataKey` with a `Recipient`: a Nitro attestation that carries a fresh RSA-2048 key made inside the enclave. KMS returns the secret encrypted to that RSA key (`CiphertextForRecipient`) and a `CiphertextBlob`, which the host stores in SSM.
2. On every later start (enclave restart or new instance) the enclave sends the stored `CiphertextBlob` to KMS `Decrypt`, again with an attestation as `Recipient`.
3. TLS and SigV4 end inside the enclave. The parent only relays bytes through `vsock-proxy`, which is allowlisted for the regional KMS endpoint alone. The parent passes the instance role credentials in.

The key policy lets the instance role use the key only with an attestation whose PCR0 (`kms:RecipientAttestation:ImageSha384`) is allowlisted, and denies `Decrypt` without an attestation and every `ReEncrypt*` for all principals. The parent instance, its role and account administrators therefore cannot read the plaintext. Account root still administers the key policy, so whoever can change it (or run `infra/deploy.sh`, which appends a new PCR0 only when it matches `EXPECT_PCR0`) decides which enclave images receive the secret. One gap remains: the host passes the key id and credentials to `kms_init`, so it can point the enclave at a KMS key it controls and learn the resulting master secret. That shows up as a new signer address, which must not be registered without a reason ([SR-16](SECURITY-REVIEW.md)).

The enclave image builds reproducibly (Go build stage pinned by digest, static binary, `FROM scratch`, all mtimes 0): the same source gives the same PCR0, and a code change gives a new one.

## State persistence

At every batch the enclave seals its full state (accounts, nonces, revoked sessions, resting orders, pending withdrawals, mailbox cursors, insurance account) with AES-256-GCM under the state key. The additional data binds the snapshot to chain id, vault, batch id and new root. The host stores it in S3 and a local cache **before** it sends `settleBatch`.

After an enclave restart, host restart or instance replacement, the host hands the enclave the snapshot of the last batch settled on chain, and the enclave accepts it only if it decrypts under its own state key and matches that chain, vault, batch and root. Lost on restore: events after the last settled batch (up to about 15 s) and the mailbox receipt history. When no valid snapshot exists, the host reports `awaitingReset` and serves nothing until the owner calls `Vault.resetEpoch()` (testnet only), which replays deposits but does not reconcile trading PnL.

## What the chain shows

| Public (chain or host) | Only inside the enclave |
|---|---|
| Deposits and withdrawals (address, amount) | Order book: prices, sizes, sides, owners |
| Batch roots, blob hashes, enclave signatures | Account balances, positions, entry prices |
| Encrypted envelopes and encrypted mailbox items | Fills and who traded with whom |
| Number of account entries and events per batch, batch timing | Per-account Merkle salts |
| Coarse liquidity bands (none/low/med/high within 0.1% and 0.5% of index), signed | Plaintext of every order, cancel, query, withdraw |
| RFQ answers (`full` / `partial` / `none`), signed | |
| Index price (Binance) and its candles | |

The price chart shows the index price, not trades, because the pool publishes no tape. A trader's own fills are drawn from receipts decrypted in their browser.

## Demo trust shortcuts

These are deliberate simplifications of a demo, not properties of the design:

- The host feeds the index price and the enclave trusts it. A malicious host can therefore force liquidations or inflate a trader's available margin ([SR-15](SECURITY-REVIEW.md)).
- The host forwards Vault `Deposit` events; the enclave checks only that the deposit index is sequential, and the Vault checks `depositsProcessed <= depositCount`. A malicious host can therefore credit a fake deposit to itself and withdraw other users' funds ([SR-14](SECURITY-REVIEW.md)).
- The chain does not verify attestations. The owner registers a signer after checking the attestation off-chain with `app/scripts/verify-attestation.js`. The Registry rejects an all-zero PCR0 (debug mode) and the `--dev` mock pattern.
- The browser displays PCR0 and the signer but does not verify the attestation itself.
- Fixed 10x isolated margin, 5% maintenance margin, liquidation into the book with an insurance account (the deployer's Vault deposit) and socialized loss; no funding, no cross margin, no auto-deleveraging.
- Single instance, single market (BTC-PERP), no high availability.
