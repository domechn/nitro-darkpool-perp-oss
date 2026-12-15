# Changelog

Notable changes. Each entry says what changed for a user or operator and how it was checked.

## [Unreleased]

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
