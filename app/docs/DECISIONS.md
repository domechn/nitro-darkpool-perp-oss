# Decisions (owner asleep, nobody to ask: simplest option picked)

1. **Enclave language: Go, not Rust** (owner ruling, 2026-12-10). Rust compile was too slow for the deploy loop. The Rust version (first working local e2e) is in git history before the commit "feat(enclave): rewrite in Go". Libs: x/crypto (curve25519, hkdf, chacha20poly1305, sha3), dcrd secp256k1, hf/nsm, `CGO_ENABLED=0`. CONTRACT.md did not change; Go passes the same ECIES, EIP-712 and batch digest vectors as JS and forge.
2. **x/crypto pinned to v0.31.0, x/sys v0.28.0, `go 1.23`** so `golang:1.23` from public.ecr.aws builds it.
3. **Foundry via docker** (`ghcr.io/foundry-rs/foundry`), no forge-std (tiny cheatcode interface in the tests).
4. **No external attestation verification on-chain.** The owner registers the signer after running `scripts/verify-attestation` (demo trust shortcut).
5. **Index price comes from the host** (Binance REST, fallback random walk). The enclave trusts it (demo trust shortcut).
6. **Deposits are forwarded by the host.** The enclave checks only sequential `depositIndex`; the Vault checks `depositsProcessed <= depositCount`.
7. **View key = the last `rpk` (X25519 reply key) a user sent.** Users who only deposited have no blob until they send a message, but they are in the tree.
8. **Fixed 10x isolated margin, 5% maintenance margin liquidation with an insurance account, no funding, no ADL, no cross margin** (review point 11).
9. **Anvil dev keys** are used for the local e2e only (public well-known keys).
10. **Testnet deployer**: `~/.nitro-darkpool/deployer.mnemonic` (m/44'/60'/0'/0/0) first, then `deployer.key`, else generated. `deployer.key` written at 01:03 by an earlier step is left in place unused.
11. **BSC testnet RPC default**: `https://bsc-testnet.publicnode.com` (the `-rpc` host returned empty replies from this host).
