# DarkPool Perp

A hidden-order BTC-PERP exchange demo: orders are encrypted to an AWS Nitro Enclave that matches them, and only Merkle roots and enclave-signed withdrawals reach the chain (BSC testnet).

Live demo: not public. A deployment is reachable only from the IPs in `ALLOWED_CIDR`; set `DOMAIN_NAME` to your own hostname.

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>wallet + session key<br/>X25519 reply key] -- "ECIES envelopes<br/>(HTTPS)" --> ALB[ALB + WAF]
  ALB --> H[Host, untrusted<br/>Node.js]
  subgraph EC2[EC2 parent instance]
    H -- "vsock (socat)" --> E[Nitro Enclave<br/>Go matching engine]
    MM[Market maker] --> H
  end
  H -- "settleBatch (relayer pays gas)" --> V[(Vault + EnclaveRegistry<br/>opBNB testnet)]
  B -- "approve / deposit" --> V
  H -- "Deposit events" --> E
  P[Binance index price] --> H
```

* `app/enclave`: Go engine (order book, isolated margin, batches, Merkle tree). Holds the signing key and the ECIES key; both are created inside the enclave and bound to its attestation.
* `app/host`: relays ciphertext, feeds the index price, forwards deposits, submits enclave-signed batches, serves the frontend, runs the relayer faucet and the index-price K-line API.
* `app/contracts`: `Vault` (custody, `settleBatch` checks the enclave signature against `EnclaveRegistry`), `EnclaveRegistry` (signer + PCR0), `MockUSDT`.
* `app/frontend`: static page; ethers, the client library and lightweight-charts are vendored (no CDN).
* `infra`: CDK stack (VPC, EC2 with Nitro Enclaves, ALB with optional HTTPS, WAF allow-list, Secrets Manager keys).

## Privacy model

| Public (chain or host) | Only inside the enclave |
|---|---|
| Deposits and withdrawals (amount, address) | Order book: prices, sizes, sides, owners |
| Batch roots, blob hashes, enclave signatures | Account balances, positions, entry prices |
| Encrypted envelopes and encrypted mailbox items | Fills and who traded with whom |
| Coarse liquidity bands (none/low/med/high within 0.1% / 0.5% of index), signed | Per-account Merkle salts |
| RFQ answers (`full` / `partial` / `none`), signed | Plaintext of every order, cancel, query, withdraw |
| Index price (Binance) and its candles | |

The host sees only ciphertext. Receipts are encrypted to the trader's X25519 reply key and signed by the enclave key. A trader can check their own balance against the on-chain root with a Merkle proof. The chart shows the index price, not trades, because the pool publishes no tape; your own fills are drawn from receipts decrypted in your browser.

## One-signature trading (session key)

1. On Connect the browser creates a secp256k1 session key and stores it in `localStorage`.
2. The wallet signs one EIP-712 `Authorize(trader, session, expiry)` (24 h).
3. Orders, cancels, account queries, position close and withdraw requests are signed by the session key and carry the authorization. No wallet prompt.
4. The enclave checks the session signature, the trader's authorization, the expiry (at most 7 days ahead) and revocation. A per-trader strictly increasing nonce blocks replays.
5. Revoke (or Re-authorize) sends a `revoke` message; the enclave refuses that key from then on.

Only on-chain transactions use the wallet: one `approve` (unlimited, test token) and each `deposit`. The faucet is paid by the relayer. Wire format and test vectors: [app/CONTRACT.md](app/CONTRACT.md).

## Layout

```
app/
  client/      shared JS crypto + Session (source of truth; scripts/sync-client.sh copies it)
  contracts/   Foundry project: Vault, EnclaveRegistry, MockUSDT
  docs/        DEMO.md (deployed run), E2E-LOCAL.md, DECISIONS.md, test vectors
  enclave/     Go enclave, Dockerfile for the EIF; vendor/ is Go module vendoring
  frontend/    index.html, style.css, app.js, vendor/ bundles
  host/        untrusted host server, K-line aggregation
  mm/          simulated market maker
  scripts/     deploy, register/revoke enclave, attestation verifier, e2e scripts
  CONTRACT.md  fixed interface between app and infra
infra/
  bin/ lib/    CDK app and stack, instance bootstrap script
  deploy.sh destroy.sh
  verify/      off-instance checks
  stub/        stub app used to test the stack alone
```

## Run locally (anvil + dev enclave)

Requires Docker (Foundry image), Go 1.24+ and Node.js 26.15.0 (`.nvmrc`; `engines` allows 26.15.0 and later 26.x).

```bash
cd app
./scripts/e2e-local.sh      # anvil, contracts, enclave --dev, host, market maker, scripted user; exit 0 = pass
./scripts/test-all.sh       # forge, go, JS vectors, attestation verifier tests
```

`--dev` returns a mock attestation (`"mock": true`). `register-enclave.js` refuses to register a mock enclave on any chain except local anvil (31337).

## Deploy

From `infra/`, with an AWS profile that can deploy the stack:

```bash
cd infra
AWS_PROFILE=<profile> REGION=ap-northeast-1 \
ALLOWED_CIDR=<cidr>[,<cidr>] \
CERTIFICATE_ARN=<ACM certificate ARN in REGION> DOMAIN_NAME=<host name on the certificate> \
VAULT_ADDRESS=0x... REGISTRY_ADDRESS=0x... USDT_ADDRESS=0x... START_BLOCK=<block> \
./deploy.sh                 # about 6 minutes
./destroy.sh                # removes the stack
```

| Variable | Meaning |
|---|---|
| `ALLOWED_CIDR` | Comma-separated IPv4 CIDRs (/16 to /32) admitted by the ALB security group and the WAF. Default: the /24 around your public IP. `0.0.0.0/0` is rejected. |
| `CERTIFICATE_ARN` | Optional. Adds an HTTPS listener on 443 and turns 80 into a 301 redirect. Without it the ALB serves plain HTTP on 80. |
| `DOMAIN_NAME` | Optional, only used for the `Url` output. Point its DNS at the `AlbDns` output. |
| `REGION`, `AWS_PROFILE` | `REGION` defaults to `ap-northeast-1`. `AWS_PROFILE` is optional; unset uses the default AWS credential chain. |
| `APP_DIR` | Defaults to `../app`. |
| `RELAYER_SECRET_ARN` | Optional, reuse an existing relayer key. |
| `REPLACE_INSTANCE` | Optional token; a new value forces a new instance even when the code is unchanged. |
| `PCR0_KEEP` | How many PCR0 values the KMS key policy keeps allowlisted (default 2). |

Changing the app replaces the instance, but the enclave keys survive (see "Persistent enclave keys"). `deploy.sh` allowlists the new image's PCR0 in the KMS key policy when it is new. The first deploy registers the signer once:

```bash
cd app
PCR0=$(aws ssm get-parameter --name /nitro-darkpool/pcr --query Parameter.Value --output text | jq -r .PCR0)
HOST_URL=https://<domain> EXPECT_PCR0=$PCR0 ./scripts/e2e-remote.sh   # waits for the keys, resetEpoch if needed, verify, register if new, scripted user
```

## Persistent enclave keys (KMS)

The enclave's signer and X25519 encryption key are derived (HKDF) from a 32-byte master secret that only the enclave can read:

1. On first start the enclave asks KMS `GenerateDataKey` with a Recipient: a Nitro attestation that carries a fresh RSA key made inside the enclave. KMS returns the secret encrypted to that RSA key and a `CiphertextBlob`, which the host stores in SSM (`/nitro-darkpool/ms-ciphertext`).
2. On every later start (enclave restart or new instance) the enclave sends the stored `CiphertextBlob` to KMS `Decrypt`, again with an attestation as Recipient.
3. The enclave talks to KMS itself: TLS and SigV4 end inside the enclave, and the parent only relays bytes through `vsock-proxy`, allowlisted for the KMS endpoint alone. The parent passes the instance role credentials in.

The key policy lets the instance role use the key only with an attestation whose PCR0 is allowlisted, and denies `Decrypt` without an attestation and all `ReEncrypt` for every principal, so neither the parent instance nor account administrators can read the secret. Builds are reproducible (pinned base image, static binary, `FROM scratch`, mtimes 0), so the same code gives the same PCR0. When the code changes, `deploy.sh` appends the new PCR0 and keeps the newest two. That append is an operator action: whoever can run `deploy.sh` (or edit the key policy as account root) decides which enclave images receive the secret.

## opBNB testnet contracts (chain 5611)

| Contract | Address |
|---|---|
| Vault (v2, blob in calldata) | [`0xD34111EFf2a864F15dd99460540E51E0c87F081f`](https://testnet.opbnbscan.com/address/0xD34111EFf2a864F15dd99460540E51E0c87F081f) |
| EnclaveRegistry | [`0x0D239c0273d05DB2596B8040CCdD239474Cc52aF`](https://testnet.opbnbscan.com/address/0x0D239c0273d05DB2596B8040CCdD239474Cc52aF) |
| MockUSDT | [`0x3783057D7e77782B44D8724D7205E3cc7ED84fC6`](https://testnet.opbnbscan.com/address/0x3783057D7e77782B44D8724D7205E3cc7ED84fC6) |

Every `settleBatch` carries the batch's encrypted blob in calldata: one fixed-size entry per changed account and one per order event (order, fill, cancel, reject), each tagged with a per-batch ECDH tag that only the trader and the enclave can compute. The page reads these from chain, not from the host (format in [app/CONTRACT.md](app/CONTRACT.md)). The earlier BSC testnet contracts (Vault `0xbF68C161...1003`) are no longer used.

The current enclave signer is listed in [app/docs/DEMO.md](app/docs/DEMO.md) and by `node app/scripts/list-enclaves.js`.

## Verify the attestation

```bash
cd app/scripts && npm ci
node verify-attestation.js --host https://<domain> --pcr0 <PCR0 from the build>
```

It checks the COSE_Sign1 ES384 signature, the certificate chain to the pinned AWS Nitro root CA (`scripts/aws-nitro-root-g1.pem`), PCR0, the nonce, and that the signer and encryption keys in the document match what the host reports. Then compare the signer with `EnclaveRegistry.isEnclave(signer)`.

## Demo steps

1. Connect the wallet and sign the one-time authorization.
2. Faucet: receive test USDT (and a little tBNB for gas).
3. Deposit to the Vault (approve once, then deposit).
4. Ask an RFQ and look at the signed liquidity bands.
5. Place an IOC buy; the fill receipt appears in the log and as an arrow on the chart.
6. Place a far GTC order, then cancel it.
7. Close the position, then withdraw; the withdrawal is paid in the next batch.
8. Check the Merkle proof of your balance against `Vault.stateRoot`.
9. Fetch the attestation; reload the page and see the connection, session and receipts survive.

## Known limits

* Demo trust shortcuts: the host feeds the index price and the enclave does not verify it; funding, cross margin and auto-deleveraging are not implemented; margin is isolated at a fixed 10x.
* Liquidation: whenever the index price updates or an order is processed, the enclave liquidates every position whose equity (balance + unrealized PnL) is at or below 5% of its notional at the index price. It cancels the account's resting orders, sells (or buys) the whole position into the book as an IOC market order, and the insurance account takes over what the book cannot fill, at the bankruptcy price (equity = 0). A 0.5% penalty on the notional goes from the remaining margin to the insurance account. If the balance ends negative, the insurance account pays the deficit; any part it cannot pay is recorded as socialized loss (no ADL). The insurance account is the deployer address (`INSURANCE_ADDRESS`): its ordinary Vault deposit is the fund, and it never trades. The account receives a `liquidation` receipt that goes on chain like the other events. The UI shows the liquidation price from the same formula.
* The session key is stored unencrypted in `localStorage`. Script running on the page origin can use it until it expires (withdrawals still only pay the trader's own address).
* Enclave state (book, balances, session revocations) is snapshotted at every settled batch: AES-256-GCM sealed with a key derived from the KMS-sealed master secret, bound to chain, vault, batch id and new root, stored in S3 (and a local cache) before `settleBatch`. After an enclave restart, host restart or instance replacement the host restores the snapshot of the last on-chain batch and the enclave checks it against the on-chain root. Events after the last batch (up to about 15 s: orders, cancels, queued withdrawals) and mailbox receipt history are lost. `Vault.resetEpoch()` (testnet only) is a manual fallback when no valid snapshot exists (the host then reports `awaitingReset`); it replays deposits and does not reconcile trading PnL.
* The faucet claim list lives on the instance and is reset when the instance is replaced.
* The browser shows PCR0 and the signer but does not verify the attestation itself; use `verify-attestation.js`.
* Single instance, single market (BTC-PERP), no high availability.

## Node.js version

The instance runs the official Node.js 26.15.0 binary (`infra/lib/bootstrap.sh`), pinned by version and SHA-256, because the Amazon Linux 2023 `nodejs26` package lagged behind that security release. To move to a new release, take the `linux-x64.tar.xz` hash from its `SHASUMS256.txt` after checking the file's signature with the [Node.js release keys](https://github.com/nodejs/release-keys):

```bash
curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt
curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt.sig
curl -fsSL -o pubring.kbx https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx
gpgv --keyring ./pubring.kbx SHASUMS256.txt.sig SHASUMS256.txt
grep linux-x64.tar.xz SHASUMS256.txt
```

Then update `NODE_VERSION` and `NODE_SHA256` in `bootstrap.sh`, `.nvmrc` and the `engines` fields.
