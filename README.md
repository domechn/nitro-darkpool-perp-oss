# DarkPool Perp

**A hidden-order BTC-PERP exchange demo: orders are encrypted to an AWS Nitro Enclave that matches them, and only Merkle roots, encrypted per-trader data and enclave-signed withdrawals reach the chain (opBNB testnet).**

[![AWS Nitro Enclaves](https://img.shields.io/badge/AWS-Nitro%20Enclaves-FF9900)](https://aws.amazon.com/ec2/nitro/nitro-enclaves/)
[![AWS CDK](https://img.shields.io/badge/AWS%20CDK-TypeScript-FF9900)](infra/)
[![Chain: opBNB testnet](https://img.shields.io/badge/chain-opBNB%20testnet%205611-F0B90B)](https://testnet.opbnbscan.com/)

> **Testnet demo.** Test tokens only, deliberate trust shortcuts (see [Known limits](#known-limits)), not audited. Deploy it in a non-production AWS account. There is no public live demo: a deployment is reachable only from the IPs in `ALLOWED_CIDR`.

## What it is

A public order book shows everyone your size, price and intent. A dark pool hides the book, but users then have to trust the operator with it. DarkPool Perp moves that trust from the operator to attested code:

1. The browser encrypts every order to a key that exists only inside an AWS Nitro Enclave. The host relays ciphertext it cannot read.
2. The enclave matches orders, keeps balances and positions, and every 15 s signs a batch: a Merkle root over all accounts, an encrypted blob with one entry per changed account and per order event, and the withdrawals to pay.
3. The `Vault` contract accepts a batch only if it is signed by a signer registered in `EnclaveRegistry` with its PCR0 (the hash of the enclave image), and pays withdrawals.
4. Each trader finds their own entries in the batch calldata by tag, decrypts them with a view key derived from their wallet, and checks their balance against the on-chain root with a Merkle proof.

Anyone can verify the enclave: its attestation document is signed by the AWS Nitro root CA, and the image builds reproducibly, so the same source gives the same PCR0.

## What it looks like

![DarkPool Perp page after Connect: index chart, encrypted order form, private position and account, liquidity bands, attestation and Merkle proof checks, settled batches](docs/assets/app-connected.png)

> The page after Connect on opBNB testnet (chain 5611), captured from the author's deployment on 2026-12-13. The chart is the index price, not trades; the pool publishes no tape.

## Key mechanisms

| Mechanism | What it means |
|---|---|
| **Encrypted orders** | ECIES (X25519, HKDF-SHA256, ChaCha20-Poly1305) to the enclave key. Order, cancel, query, withdraw and revoke all travel as ciphertext. |
| **One-signature trading** | The wallet signs one EIP-712 `Authorize` that delegates to a browser session key for 24 h. Only `approve` and `deposit` open the wallet. |
| **Signed, coarse public signals** | Liquidity bands (none/low/med/high within 0.1% and 0.5% of index) and RFQ answers (`full`/`partial`/`none`), both signed by the enclave. No book, no tape. |
| **Private data on chain** | Every `settleBatch` carries the batch blob in calldata, each entry tagged with a per-batch ECDH tag that only the trader and the enclave can compute. The page reads it from chain, not from the host. |
| **Self-verified balances** | Merkle proof of your own leaf against `Vault.stateRoot`, computed in the browser. |
| **Recoverable view key** | Derived from a fixed EIP-712 `ViewKey` wallet signature, so another browser or device recovers the same history. |
| **Keys bound to the image** | The enclave's keys come from a master secret that AWS KMS releases only to an attested enclave with an allowlisted PCR0. Neither the parent instance nor account administrators can read it (as long as the host does not substitute its own KMS key, see [SR-16](docs/SECURITY-REVIEW.md)). |
| **Restart without losing the book** | At every batch the enclave seals its state and the host stores it in S3 before settlement; after a restart or instance replacement the enclave restores it and checks it against the on-chain root. |
| **Private liquidation** | 10x isolated margin, liquidation at 5% maintenance margin into the book, insurance account and socialized loss, all inside the enclave. |

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>wallet + session key<br/>X25519 view key] -- "ECIES envelopes<br/>(HTTPS)" --> ALB[ALB + WAF<br/>IP allowlist]
  ALB --> H[Host, untrusted<br/>Node.js]
  subgraph EC2[EC2 parent instance]
    H -- "vsock (socat)" --> E[Nitro Enclave<br/>Go matching engine]
    MM[Market maker] --> H
  end
  E -- "attested GenerateDataKey / Decrypt" --> KMS[AWS KMS]
  H -- "sealed snapshots" --> S3[(Amazon S3)]
  H -- "settleBatch (relayer pays gas)" --> V[(Vault + EnclaveRegistry<br/>opBNB testnet)]
  B -- "approve / deposit" --> V
  H -- "Deposit events" --> E
  P[Binance index price] --> H
```

| Path | Content |
|---|---|
| `app/enclave/` | Go engine: order book, isolated margin, liquidation, batches, Merkle tree, KMS client, attestation. `vendor/` is Go module vendoring. |
| `app/host/` | Untrusted host: relays ciphertext, feeds the index price, forwards deposits, stores snapshots, submits batches, serves the frontend, faucet, K-line API. |
| `app/client/` | Shared JS crypto and session library, the source of truth for `host/lib`, `mm/lib` and the frontend bundle (`scripts/sync-client.sh`). |
| `app/contracts/` | Foundry project: `Vault`, `EnclaveRegistry`, `MockUSDT`. |
| `app/frontend/` | Static page; ethers, the client library and lightweight-charts are vendored (no CDN). |
| `app/mm/` | Simulated market maker. |
| `app/scripts/` | Contract deploy, register/revoke/list enclaves, `resetEpoch`, attestation verifier, local and remote e2e, test runner. |
| `app/CONTRACT.md` | The fixed interface: wire protocol, EIP-712 types, blob format, test vectors. |
| `app/docs/vectors/` | Test vectors read by the Go, JS and Solidity tests. |
| `infra/` | AWS CDK stack (VPC, EC2 with Nitro Enclaves, ALB with optional HTTPS, WAF allowlist, KMS key, S3 snapshots, Secrets Manager), bootstrap script, `deploy.sh`, `destroy.sh`. |
| `infra/verify/` | Off-instance checks (attestation, stack wallets, headless UI checks). |
| `infra/stub/` | Minimal app to test the stack alone. |
| `docs/` | Architecture, deploy guide, design decisions, assets. |

## Run locally

Requires Docker (for the Foundry image), Go 1.24+ and Node.js 26.15.0 (`.nvmrc`; `engines` allows later 26.x).

```bash
cd app
./scripts/e2e-local.sh      # anvil, contracts, enclave --dev, host, market maker, scripted user; exit 0 = pass
./scripts/test-all.sh       # forge, go, JS vectors, attestation verifier, liquidation price tests
```

`--dev` runs the enclave outside Nitro with random keys and a mock attestation (`"mock": true`). `register-enclave.js` refuses to register a mock enclave on any chain except local anvil (31337).

## Deploy

Full guide, with every variable and the operating runbook: [docs/DEPLOY.md](docs/DEPLOY.md). In short:

```bash
# 1. contracts (deployer key in ~/.nitro-darkpool/)
cd app
docker run --rm -v "$PWD:/w" -w /w/contracts --entrypoint forge ghcr.io/foundry-rs/foundry:latest build
(cd scripts && npm ci) && NETWORK=opbnb node scripts/deploy-bsc-testnet.js

# 2. stack (about 6 minutes). PCR0 comes from your own build of this commit, see docs/DEPLOY.md
cd ../infra
set -a; . ../app/.run/addresses-opbnb.env; set +a
PCR0=<PCR0 of your own build>
AWS_PROFILE=<profile> ALLOWED_CIDR=<cidr> CERTIFICATE_ARN=<arn> DOMAIN_NAME=<host> INSURANCE_ADDRESS=$OWNER EXPECT_PCR0=$PCR0 ./deploy.sh

# 3. verify the attestation, register the signer, run the scripted user
cd ../app
NETWORK=opbnb HOST_URL=https://<host> EXPECT_PCR0=$PCR0 ./scripts/e2e-remote.sh
```

**Prerequisites:** a non-production AWS account; a Region with Nitro Enclaves and `m6i.xlarge` capacity (default `ap-northeast-1`), CDK bootstrapped there; AWS CLI v2, Docker, Go 1.24+, Node.js 26.15.0, `jq`; test BNB on opBNB testnet for the deployer and the relayer.

**Costs.** About $7 a day while the stack runs (m6i.xlarge, ALB, WAF; measured in `ap-northeast-1`), plus small S3, KMS and SSM charges. `infra/destroy.sh` removes it.

## opBNB testnet contracts

The contracts this repository was tested with (chain 5611):

| Contract | Address |
|---|---|
| Vault (v2, blob in calldata) | [`0xD34111EFf2a864F15dd99460540E51E0c87F081f`](https://testnet.opbnbscan.com/address/0xD34111EFf2a864F15dd99460540E51E0c87F081f) |
| EnclaveRegistry | [`0x0D239c0273d05DB2596B8040CCdD239474Cc52aF`](https://testnet.opbnbscan.com/address/0x0D239c0273d05DB2596B8040CCdD239474Cc52aF) |
| MockUSDT | [`0x3783057D7e77782B44D8724D7205E3cc7ED84fC6`](https://testnet.opbnbscan.com/address/0x3783057D7e77782B44D8724D7205E3cc7ED84fC6) |

The registered enclave signers and their PCR0 values are on chain. To list every `EnclaveRegistered` / `EnclaveRevoked` event and the current `isEnclave` state (read-only):

```bash
cd app/scripts && npm ci
RPC_URL=https://opbnb-testnet-rpc.bnbchain.org CHAIN_ID=5611 \
REGISTRY_ADDRESS=0x0D239c0273d05DB2596B8040CCdD239474Cc52aF START_BLOCK=232295076 \
node list-enclaves.js
```

The earlier BSC testnet contracts (chain 97) are no longer used.

## Verify the attestation

```bash
cd app/scripts && npm ci
node verify-attestation.js --host https://<host> --pcr0 <PCR0 from the build>
```

It checks the COSE_Sign1 ES384 signature, the certificate chain to the pinned AWS Nitro root CA (`app/scripts/aws-nitro-root-g1.pem`), PCR0, the nonce, and that the signer and encryption keys in the document match what the host reports. Then compare the signer with `EnclaveRegistry.isEnclave(signer)`.

## Demo walkthrough

1. Connect the wallet and sign the one-time authorization and the view-key message.
2. Get test funds: test USDT and a little test BNB for gas, paid by the relayer.
3. Deposit to the Vault (approve once, then deposit).
4. Ask an RFQ and look at the signed liquidity bands.
5. Place an IOC buy; the fill receipt appears in the log and as an arrow on the chart.
6. Place a far GTC order, then cancel it.
7. Close the position, then withdraw; the withdrawal is paid in the next batch.
8. Check the Merkle proof of your balance against `Vault.stateRoot`.
9. Fetch the attestation; reload the page and see the connection, session and receipts survive.

## Known limits

- **Demo trust shortcuts:** the host feeds the index price and forwards deposits; the chain does not verify attestations (the owner registers a signer after checking it off-chain); the browser shows PCR0 and the signer but does not verify the attestation itself. See [docs/DECISIONS.md](docs/DECISIONS.md).
- **Trading model:** single market (BTC-PERP), fixed 10x isolated margin; no funding, cross margin or auto-deleveraging.
- **Liquidation:** when the index updates or an order is processed, every position whose equity (balance + unrealized PnL) is at or below 5% of its notional at the index price is liquidated. The enclave cancels the account's resting orders, sends the whole position into the book as an IOC market order, and the insurance account takes what the book cannot fill at the bankruptcy price (equity = 0). A 0.5% penalty on the notional goes from the remaining margin to the insurance account. A negative balance is paid by the insurance account; any part it cannot pay is recorded as socialized loss. The insurance account is the deployer address (`INSURANCE_ADDRESS`): its Vault deposit is the fund, and it never trades. The UI shows the liquidation price from the same formula.
- **Session key** is stored unencrypted in `localStorage`. Script running on the page origin can use it until it expires; withdrawals still pay only the trader's own address.
- **Restarts:** events after the last settled batch (up to about 15 s) and the mailbox receipt history are lost on restore. `Vault.resetEpoch()` (testnet only) is the manual fallback when no valid snapshot exists; it replays deposits and does not reconcile trading PnL.
- **Faucet** claim list lives on the instance and resets when the instance is replaced.
- **Availability:** single instance, no high availability.

## Security considerations

Before you run this beyond a demo account:

- **Who can change the KMS key policy decides which images get the keys.** `deploy.sh` allowlists a new PCR0 only when it equals `EXPECT_PCR0` from your own build (or when you set `TRUST_INSTANCE_PCR0=1`), and account root administers the key. Restrict who can deploy, and review every PCR0 you allowlist.
- **The Registry owner is a single key.** It can register any signer. For anything beyond a testnet, put registration behind a multisig or on-chain attestation verification.
- **The host can still steal in this demo.** Forwarded deposits are not bound on chain, the index price is not verified, and the host chooses the KMS key in `kms_init`. [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) describes each one and its fix.
- **Access is an IP allowlist, not identity.** WAF and the security group admit `ALLOWED_CIDR` only. Keep it narrow; do not open `0.0.0.0/0` (the stack rejects it).
- **Keys on the instance.** The relayer and market-maker keys are in Secrets Manager and in mode 0600 env files on the instance; they pay gas and quote liquidity and cannot sign batches. Use dedicated test keys with small balances.
- **Third-party price.** The index price comes from a public Binance endpoint through the host. A production system needs an oracle the enclave verifies.

## Documentation

| Document | Content |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, trust boundaries, order and batch flow, keys, KMS, state persistence, privacy model |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Deploy, register, verify, operate, destroy; all variables; Node.js pin update |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Design decisions and the reasons for them |
| [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) | Security review: scanners, fixed findings, open findings with their fixes |
| [app/CONTRACT.md](app/CONTRACT.md) | Wire protocol, EIP-712 types, batch blob format, test vectors |
| [CHANGELOG.md](CHANGELOG.md) | Notable changes |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow and the rules the tests enforce |
| Run records: [app/docs/E2E-LOCAL.md](app/docs/E2E-LOCAL.md), [app/docs/DEMO.md](app/docs/DEMO.md), [infra/docs/STUB-DEPLOY.md](infra/docs/STUB-DEPLOY.md) | Dated outputs of the first local, stack and remote runs (December 2026, mostly BSC testnet). Kept as evidence; the guides above are current. |

## Third-party code

Vendored in this repository: TradingView lightweight-charts (`app/frontend/vendor/lightweight-charts.js`, Apache-2.0, license file next to it); ethers and the `@noble` libraries inside `app/frontend/vendor/darkpool.bundle.js` (built by `app/scripts/sync-client.sh`); Go modules under `app/enclave/vendor/` with their license files. `app/scripts/aws-nitro-root-g1.pem` is the public AWS Nitro Enclaves root certificate.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md). Please do not open a public issue.

## License

No license has been chosen for this repository yet. Until a `LICENSE` file is added, no license is granted to use, copy or modify the code.

## Disclaimer

This is sample code for demonstration and education, running on testnets with test tokens. It is not audited and not intended for production use as is. You are responsible for testing, securing and adapting it to your own requirements.
