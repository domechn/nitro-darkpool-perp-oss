# Local end-to-end run (anvil)

> **Run record, 2026-12-10.** The dated output of the first passing local run, kept as evidence. Test counts and the "Known gaps" below describe the code at that date; several gaps (real attestation, KMS keys, state snapshots) were closed later. The current commands are in the [README](../../README.md#run-locally).

Run on 2026-12-10, macOS arm64. Enclave runs with `--dev` (mock attestation); chain is a local anvil (docker foundry image), chain id 31337.

## Command

```
./scripts/e2e-local.sh        # exit code 0 = pass
./scripts/test-all.sh         # forge, go, JS vectors, attestation verifier tests
```

The script installs deps, builds the Go enclave (`go test` then `go build`), starts anvil in docker, deploys the contracts, starts `darkpool-enclave --dev`, the host (relayer key only pays gas) and the market maker, registers the enclave signer in `EnclaveRegistry` after running the attestation verifier, then runs `scripts/e2e-user.js`.

## Pass output (tail of the run, exit 0)

```
=== install deps ===
=== build enclave (Go) ===
=== anvil + deploy ===
=== enclave (--dev) + host ===
=== register enclave signer (verify attestation first) ===
=== market maker ===
=== scripted user ===
PASS attestation (MOCK dev doc, accepted with allowMock) pcr0=4d4d4d4d4d4d4d4d... signer=0x76ee7e5e8316dcac1990d7d68b1d4c5eaf7aafdd
PASS signer is registered in EnclaveRegistry
PASS faucet mint + deposit 5000 USDT (tx 0xf12e441d39d5e8a8c8c1ee15a17c736ac5d48140c874453b94f3c3f9a5959d38)
PASS enclave credited the deposit, receipt signature valid
PASS liquidity bands {"bid":{"p10":"med","p50":"high"},"ask":{"p10":"med","p50":"high"}}
PASS RFQ 0.1 BTC buy answered: full (signed)
PASS RFQ 1000 BTC buy answered: partial (signed)
PASS encrypted GTC order accepted, ack receipt seq=239 sigOk=true
PASS order cancelled
PASS fill receipt: bought 10000000 (1e-8 BTC) @ 60018000000, pos 10000000, signature valid
PASS my balance/position verified: Merkle proof against on-chain root 0x3c242f191f7a950a... (batch 1)
PASS per-user blob decrypts with my view key and matches the committed leaf
     batch 1 tx 0xc646053d5025e5f4300e02b7863b04c384a6f452c1051812e111ac69db8055ac root 0x3c242f191f7a950a2aaed1401d2ff81ff7443bcb1c6f24207b49a9ac3156a4d8
     batch 0 tx 0x7a354c57245c139219c731bde4e9e290dcef9de02e00409267d2e8e2f6152c93 root 0xa82f6d69a87b69d593740b1330733a390a4229ee9e087f23883dbaaee5e63104
PASS position closed @ 59982000000, balance 4996400000
PASS withdraw 1000 USDT queued (queued_for_next_batch)
PASS withdrawal paid on chain: wallet USDT +1000000000
PASS final enclave balance 3996400000
E2E USER OK
=== tests ===
E2E LOCAL PASSED
```

## What each step proved

| Step | Proves |
|---|---|
| attestation + register | host returns the enclave attestation; verifier accepts it only as MOCK (`--allow-mock`, dev); signer registered in the Registry (PCR0 non-zero) |
| faucet + deposit, credited | `Deposit(user, amount, depositIndex)` event forwarded by the host, credited in order inside the enclave, receipt signature valid |
| liquidity bands, RFQ | public outputs are coarse (low/med/high, full/partial/none), enclave-signed, and the market maker's hidden orders are visible only that way |
| GTC order, cancel | order arrives as ECIES + EIP-712 envelope (host sees ciphertext), ack and cancel receipts are signed and encrypted to the user's reply key |
| IOC buy fill | continuous matching against the maker's hidden book, fill receipt with the enclave's signature |
| batch, Merkle proof | after state changed the enclave built a batch (every 15 s, only on change), the relayer's `settleBatch` passed (signer registered, root chains), `Vault.stateRoot` equals the user's committed root, the user's leaf recomputed locally verifies against the on-chain root, the per-user blob decrypts with the view key |
| close position | realised PnL and margin accounting (10x isolated) |
| withdraw | enclave-checked withdrawal paid by the Vault in the next batch; wallet USDT rose by exactly 1000 |

## Test results

* forge: 8 passed (settleBatch happy path, chained roots, wrong signer, wrong prevRoot/batchId/deposits, tampered withdrawals and replay, zero PCR0 and non-owner registry calls, `resetEpoch` owner only, digest vector).
* go (enclave): 7 passed. ECIES, EIP-712 order (digest and signature) and batch digest vectors from CONTRACT.md, plus matching/PnL, margin rejection, Merkle proofs, bands and RFQ.
* JS (`client/test/vectors.test.js`): same ECIES, EIP-712 and batch digest vectors pass. The batch digest also matches `cast` and `forge test`.
* `scripts/test/verify-attestation.test.js`: synthetic Nitro-shaped COSE_Sign1 with a generated P-384 chain: valid doc accepted; bad signature, wrong PCR0, wrong nonce, untrusted root, the pinned AWS root against the synthetic chain, and a mock document are all rejected (mock only with `--allow-mock`).
* docker: `docker buildx build --platform linux/amd64 enclave/` builds (Go deps vendored because the colima VM cannot reach proxy.golang.org).

## BSC testnet (chain 97)

Deployer: `0x<DEPLOYER>` (from `~/.nitro-darkpool/deployer.mnemonic`, m/44'/60'/0'/0/0). Balance read 0.1986 tBNB before deploy. RPC: `https://bsc-testnet.publicnode.com`.

| Contract | Address |
|---|---|
| MockUSDT | `0x8E4D2A5c9dFa8d13e43D1eC0AcafDEbd6B8a2d7C` |
| EnclaveRegistry | `0x2FA5DF9E6720e4a85bcE8D7aF0807c4A068695bE` |
| Vault | `0xbF68C1613130Ae55D6aEE7AEdf081C822a081003` (deployed at block 147508627 and earlier contracts from 147508602) |

`./scripts/e2e-bsc-testnet.sh` (enclave `--dev` locally, real chain 97) also passed once against these contracts: registration, deposit, fill, batches 0 and 1 settled, Merkle proof against the on-chain root, withdrawal paid. Because the Vault root is now non-zero, the next run needs `Vault.resetEpoch()` from the owner (documented, testnet only). To redeploy: `docker run ... forge build` then `node scripts/deploy-bsc-testnet.js`.

## Known gaps

* Attestation is a MOCK in `--dev`. The real `/dev/nsm` path (`attest_linux.go`, hf/nsm) and the full COSE + certificate chain check against the pinned AWS Nitro root were tested only with a synthetic chain, never with a real Nitro document. First real-EIF run is the infra worker's.
* The EIF itself (`nitro-cli build-enclave`), vsock bridge and `start.sh` (`ip link set lo up`, socat VSOCK) were not run; only the image's amd64 build and the binary starting were checked.
* The frontend was syntax-checked and its crypto path is the same client lib the e2e uses, but it was not clicked through in a browser with MetaMask.
* Index price is fed by the host and trusted by the enclave. Deposits are forwarded by the host and trusted by sequence only (demo trust shortcuts).
* No funding, ADL, cross margin or per-account RFQ rate limit (review point 11). Unrealised profit is not withdrawable; the engine does not revalue resting orders' margin.
* Enclave restart loses all state (in-memory, no WAL). `Vault.resetEpoch()` re-chains the root and the host replays deposits, but trading PnL and withdrawals already paid are not reconciled. Testnet only.
* A batch whose `settleBatch` fails on chain (for example the signer is not yet registered) is retried by the host with the same data; withdrawals in it are not re-queued by the enclave.
* Users who only deposited and never sent a signed message have no view key, so no blob; they still appear in the tree.
* Colima VM DNS could not reach proxy.golang.org, hence vendored Go dependencies (`enclave/vendor`, 2 MB).
