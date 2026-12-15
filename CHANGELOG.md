# Changelog

Notable changes. Each entry says what changed for a user or operator and how it was checked.

## [Unreleased]

### Security

Findings and evidence are in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md). None of these change the enclave image (PCR0) or the contracts.

- `infra/deploy.sh` no longer allowlists the PCR0 the instance reports by itself. It needs `EXPECT_PCR0` (your own build) or an explicit `TRUST_INSTANCE_PCR0=1`.
- `register-enclave.js` refuses a real enclave without `EXPECT_PCR0`.
- The host binds `HOST` (default `127.0.0.1`; EC2 sets `0.0.0.0`) and sends CSP, `X-Frame-Options`, `nosniff` and `Referrer-Policy`. `/api/config` and error messages no longer reveal an `RPC_URL` that carries a path, query or credentials. The static file check no longer matches sibling directories.
- The frontend escapes host-supplied strings before they reach `innerHTML`.
- Stack: IMDS hop limit 1, the ALB drops invalid header fields, KMS key rotation is on, `aws-cdk-lib` 2.279.0. A deploy replaces the instance (new app hash); the signer stays the same.
- `e2e-local.sh` publishes anvil on `127.0.0.1` only. `verify-attestation.js` compares PCR0 case-insensitively.

### Documentation

- README restructured: what it is, screenshot, key mechanisms, architecture, run, deploy, limits, security considerations.
- New `docs/ARCHITECTURE.md` (components, trust boundaries, order and batch flow, key inventory, KMS, state persistence), `docs/DEPLOY.md` (deploy, register, operate, destroy) and `docs/DECISIONS.md` (merged app and infra decision logs).
- `app/CONTRACT.md` now documents the `restore` method, the snapshot format and state key, the `ViewKey` EIP-712 type and the opBNB testnet chain.
- Added `CONTRIBUTING.md`, `SECURITY.md` and GitHub issue and pull request templates. Dated run records are marked as such.

## 2026-12-13 — Recoverable view key (`e612b79`)

- The X25519 view key is derived from a fixed EIP-712 `ViewKey(trader, version)` wallet signature instead of being random per browser. Switching browsers, using another device or clearing storage no longer loses the receipt history or the ability to decrypt one's own on-chain batch entries. No enclave, PCR0 or contract change.
- Keys made by earlier versions are still read from `localStorage` until the next interactive Connect.
- Checked with new deterministic-derivation, domain-separation and ECIES round-trip tests in `app/client/test/vectors.test.js`.

## 2026-12-11 — Initial open-source release (`18e9610`)

- Go matching engine in a Nitro Enclave with KMS-sealed keys bound to PCR0, reproducible image, sealed per-batch state snapshots in S3.
- Vault, EnclaveRegistry and MockUSDT on opBNB testnet, with encrypted per-trader batch blobs in `settleBatch` calldata.
- Session keys, liquidity bands, RFQ, liquidation with an insurance account, index-price K-line chart.
- AWS CDK stack with ALB, WAF allowlist and optional HTTPS.
- Run records: [app/docs/E2E-LOCAL.md](app/docs/E2E-LOCAL.md), [app/docs/DEMO.md](app/docs/DEMO.md), [infra/docs/STUB-DEPLOY.md](infra/docs/STUB-DEPLOY.md).
