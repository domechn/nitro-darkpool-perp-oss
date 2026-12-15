# Design decisions

Why the code is the way it is. Each entry states the decision and the reason; "trust shortcut" marks a simplification a production system would replace. The architecture itself is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Enclave and crypto

1. **Enclave in Go, not Rust.** The first working version was Rust; it was rewritten in Go because Rust build times slowed the deploy loop. Libraries: `golang.org/x/crypto` (curve25519, hkdf, chacha20poly1305, sha3), `decred/dcrd` secp256k1, `hf/nsm`, AWS SDK for Go v2 (KMS). `CGO_ENABLED=0`, static binary.
2. **Go modules vendored** (`app/enclave/vendor`). The build does not need the module proxy, which some build VMs cannot reach, and the image contents are fixed by the repository.
3. **Reproducible enclave image.** Go build stage pinned by digest, final image `FROM scratch` with the binary and a CA bundle, all mtimes 0. The same source gives the same PCR0, so the KMS key policy and the Registry can be tied to a code version.
4. **One wire format, three implementations checked by shared vectors.** Go (enclave), JS (`app/client`) and Solidity (`forge test`) must pass the same ECIES, EIP-712, key-derivation and batch-digest vectors in `app/docs/vectors/` and [app/CONTRACT.md](../app/CONTRACT.md).
5. **Keys derived from one KMS-sealed master secret.** Signer, encryption key, salt secret and state key are HKDF outputs of a 32-byte secret that KMS releases only to an attested enclave with an allowlisted PCR0. The signer survives restarts and instance replacement, so the chain does not need a new registration per deploy.
6. **Sealed state snapshot per batch, stored before settlement.** The host keeps the snapshot (S3 plus a local cache) but cannot read or alter it: it is AES-256-GCM sealed and bound to chain, vault, batch id and root. Storing it before `settleBatch` means every settled root has a snapshot to restore from.

## Trading model

7. **Fixed 10x isolated margin, 5% maintenance margin, liquidation into the book, insurance account, socialized loss.** No funding, no cross margin, no auto-deleveraging. Enough to show private liquidation without the full risk engine.
8. **Index price fed by the host** from Binance REST, with a random-walk fallback that is not charted. Trust shortcut.
9. **Deposits forwarded by the host.** The enclave accepts only the next sequential deposit index and the Vault checks `depositsProcessed <= depositCount`. Trust shortcut.
10. **No trade tape.** The chart shows the index price; showing executed prices would leak what the pool hides.
11. **Session keys for one-signature trading.** One EIP-712 `Authorize` per 24 h delegates signing to a browser key; a shared per-trader nonce counter is the replay protection; `revoke` ends a session for good.
12. **View key derived from a wallet signature.** The X25519 view key is HKDF over a fixed EIP-712 `ViewKey(trader, version)` signature, so any RFC 6979 wallet re-derives the same key on another browser or device. No server-side key custody and no enclave or contract change. The enclave uses the last view key (`rpk`) a trader sent; a trader who has only deposited has no blob entries yet but is in the tree.

## Chain

13. **No on-chain attestation verification.** The owner registers a signer after `verify-attestation.js` passes. The Registry rejects an all-zero PCR0 (debug mode) and the `--dev` mock pattern; `register-enclave.js` refuses mock enclaves on any chain except local anvil. Trust shortcut.
14. **Encrypted batch blob in calldata.** Traders read their data from the chain, not from the host, and the enclave signature binds the blob hash to the settlement.
15. **opBNB testnet by default.** Low gas for one transaction per batch. The scripts still support BSC testnet, where the project started (`NETWORK=bsc`, the scripts' default; pass `NETWORK=opbnb` for opBNB).
16. **Foundry through its Docker image**, no `forge-std` (a small cheatcode interface in the tests).

## Infrastructure

17. **Dedicated VPC, two public subnets, no NAT.** The ALB needs two Availability Zones; nothing else in the account is touched. The instance has a public IP for outbound traffic only.
18. **ALB plus AWS WAF, allowlist only.** WAF default action Block with one Allow rule for `ALLOWED_CIDR`; the ALB security group admits the same CIDRs; the instance accepts port 8080 from the ALB security group only. CIDRs are limited to /16 to /32, so `0.0.0.0/0` cannot be passed. HTTPS is optional through an ACM certificate.
19. **EIF built on the instance**, never cross-compiled on a developer machine, and PCRs published to SSM for the deploy script and the verifier.
20. **Instance replaced when the app changes.** The instance construct id carries a hash of the bootstrap script, the app asset and the chain variables, so new code gives a new instance and `cfn-signal` targets the right logical id. `ALLOWED_CIDR` is not in the hash, so a CIDR change updates the security group and WAF in place.
21. **Fail fast on bootstrap errors.** An `ERR` trap sends `cfn-signal -e 1` instead of waiting for the 40-minute creation timeout.
22. **Keys generated in Secrets Manager** (relayer, market maker) and written only to mode 0600 env files on the instance. The market maker never receives the relayer key. The app asset excludes `.run/`, keys, mnemonics and `.env` files.
23. **No SSH.** IMDSv2 required; access through SSM Session Manager.
24. **VPC Block Public Access exclusion is opt-in** (`BPA_EXCLUSION=true`), for Regions where BPA blocks the instance's internet access.
25. **Pinned Node.js binary** with a SHA-256 checked in bootstrap, because the Amazon Linux 2023 package lagged behind a security release. See [DEPLOY.md](DEPLOY.md#update-the-pinned-nodejs).
