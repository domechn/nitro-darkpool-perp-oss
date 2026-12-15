# CONTRACT (app <-> infra)

The fixed interface between `app/` and `infra/`: how the enclave is built and run, the wire protocol, the crypto and the on-chain formats. The infra stack builds against exactly this. A change here is a breaking change for both sides and for the test vectors below. For the overall design see [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## Build and run

| Item | Command / value |
|---|---|
| Enclave image | from `app/`: `docker build -t darkpool-enclave:latest enclave/` (linux/amd64; Go build stage pinned by digest, final image `FROM scratch` with the static binary and a CA bundle, all mtimes 0, so equal sources give an equal PCR0) |
| EIF | `nitro-cli build-enclave --docker-uri darkpool-enclave:latest --output-file enclave.eif` |
| Run enclave | `nitro-cli run-enclave --eif-path enclave.eif --enclave-cid 16 --cpu-count 2 --memory 1536` (NOT `--debug-mode`, PCRs would be all zero and the Registry rejects them) |
| Host | `cd host && npm ci && npm start` (Node.js 26.15.0). Listens on `HOST`:`PORT` (default `127.0.0.1:8080`; the EC2 unit sets `HOST=0.0.0.0` behind the ALB-only security group). Every response carries a CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY` and `nosniff`. `GET /health`, `GET /api/attestation?nonce=<hex>`, frontend at `/` |
| Host env | `HOST`, `PORT`, `ENCLAVE_ADDR` (default `127.0.0.1:5005`), `RPC_URL`, `CHAIN_ID`, `VAULT_ADDRESS`, `REGISTRY_ADDRESS`, `USDT_ADDRESS`, `RELAYER_KEY`, `START_BLOCK`, `INSURANCE_ADDRESS`, `INDEX_MODE`; on EC2 also `KMS_KEY_ID`, `MS_PARAM`, `SNAPSHOT_BUCKET`, `AWS_REGION` |
| Market maker | `cd mm && npm ci && npm start`, env `HOST_URL` plus the chain vars (`RPC_URL`, `CHAIN_ID`, `VAULT_ADDRESS`, `USDT_ADDRESS`, `MM_KEY`) |
| Enclave bridge on EC2 | parent runs `socat TCP-LISTEN:5005,bind=127.0.0.1,fork,reuseaddr VSOCK-CONNECT:16:5005`; host talks only to `ENCLAVE_ADDR` |
| Enclave inside EIF | entrypoint `darkpool-enclave --vsock-port 5005` (listens on vsock directly). For KMS it dials vsock CID 3 port 8000, where the parent runs `vsock-proxy 8000 kms.<region>.amazonaws.com 443` with an allowlist of that one host |
| Dev enclave | `darkpool-enclave --dev [--listen 127.0.0.1:5005] [--dev-ms <32-byte hex>]` returns a mock attestation (`"mock": true`); `--dev-ms` fixes the master secret so keys and snapshots survive a local restart |

Chain params needed at runtime: `CHAIN_ID` (5611 on opBNB testnet, 97 on BSC testnet, 31337 on local anvil), contract addresses from `contracts/script/Deploy.s.sol` (`scripts/deploy.sh` wraps it for anvil; `scripts/deploy-bsc-testnet.js` deploys from the forge artifacts to BSC testnet or, with `NETWORK=opbnb`, opBNB testnet). After the first start of an enclave with a new master secret, the owner registers its signer: `node scripts/register-enclave.js` (reads `/api/attestation`, runs verify-attestation, calls `EnclaveRegistry.registerEnclave`). A restart with the same master secret keeps the signer and restores state from the sealed snapshot (`restore` below); `Vault.resetEpoch()` (testnet only) is needed only when no valid snapshot exists.

## Enclave wire protocol

TCP (also inside the enclave, bridged to vsock port 5005). A frame is a 4-byte big-endian length followed by that many bytes of UTF-8 JSON.
Request `{"id":n,"method":"...","params":{}}`, reply `{"id":n,"result":...}` or `{"id":n,"error":"..."}`. The enclave never initiates a connection.

Units: price = USDT micro per 1 BTC (`60000000000` = 60,000 USDT); size = 1e-8 BTC; balances = USDT micro (6 decimals). Large integers travel as decimal strings. Addresses and 32-byte values are `0x` hex.

| Method | Params | Result |
|---|---|---|
| `health` | none | `{"ok":true}` (required) |
| `attestation` | `{"nonce":"<hex>"}` | `{"doc_b64","signer_address","enc_pubkey_hex","pcr0_hex","mock":bool}` (required). Real: COSE_Sign1 from `/dev/nsm`, `public_key` = 65-byte uncompressed secp256k1 signer key, `user_data` = 32-byte X25519 enc pubkey, `nonce` echoed. `--dev`: JSON document with `"MOCK": true`, `mock:true` |
| `info` | none | `{keys_ready:false, mock}` before `kms_init`; afterwards signer, enc pubkey, configured, chain id, vault, index price, next batch id, deposits processed, `min_size_e8` (minimum order size, 1e-8 BTC units), `max_value` (upper bound of raw price/size), `mmr_bp` (maintenance margin), `liq_fee_bp` (liquidation penalty), `insurance`, `insurance_balance`, `socialized_loss` |
| `kms_init` | `{region, key_id, access_key_id, secret_access_key, session_token, ciphertext_b64?}` | not with `--dev`. Without `ciphertext_b64`: KMS `GenerateDataKey`, returns `{ciphertext_b64, created:true, signer_address, enc_pubkey_hex}` for the host to store. With it: KMS `Decrypt`. Both send a Recipient (attestation with a fresh in-enclave RSA-2048 key, `RSAES_OAEP_SHA_256`), so only the enclave sees the plaintext. Every method except `health`, `info`, `kms_init` fails with `enclave keys not initialized` until it succeeds |
| `restore` | `{chain_id, vault, batch_id, state_root, snapshot_b64, insurance?}` | instead of `configure`, when the chain root is non-zero: loads the sealed snapshot of batch `batch_id`. Rejected unless it decrypts under this enclave's state key with AAD bound to chain, vault, batch id and `state_root`, and its header matches (`nextBatchId = batch_id + 1`, `prevRoot = state_root`) |
| `configure` | `{chain_id, vault, next_batch_id?, prev_root?, insurance?}` | once per enclave life; sets the EIP-712 domain, the chain cursor and the insurance account |
| `price` | `{price}` | sets index price (host fed, demo trust shortcut) |
| `deposit` | `{user, amount, index}` | host forwards Vault `Deposit` events; `index` must equal the next unprocessed index (replays are ignored) |
| `submit` | `{envelope: "<hex ECIES>"}` | `{seq, ...}`. Envelope plaintext JSON, see below |
| `mailbox` | `{trader, after}` | `{items:[{i, ct}]}` ciphertexts encrypted to the trader's reply key |
| `bands` | none | signed `{payload, sig, signer}`; coarse liquidity bands (low/med/high, none) within 0.1% / 0.5% of index |
| `rfq` | `{side, size}` | signed answer `full` / `partial` / `none` (simple global counter, 60/min) |
| `batches` | `{since?}` | `{batches:[{batchId, prevRoot, newRoot, blobHash, depositsProcessed, withdrawals:[{user,amount}], sig, signer, blob (0x hex bytes), ts, snapshot?}]}`; `snapshot` (base64, newest batch only) is the sealed state after that batch, which the host stores before `settleBatch` |
| `batch_now` | none | test hook: build a batch immediately if state changed (normally every 15 s) |

### Envelope plaintext (before ECIES)

```json
{"kind":"order|cancel|withdraw|query|revoke","rpk":"<32-byte X25519 reply pubkey, 0x hex>","sig":"0x<EIP-712 signature r||s||v>",
 "order":{"trader","side":0|1,"price","size","tif":0|1,"nonce"} }
```
`side` 0 = buy, 1 = sell. `tif` 0 = GTC, 1 = IOC. `cancel`: `{trader, orderHash, nonce}`. `withdraw`: `{trader, amount, nonce}`. `query`: `{trader, nonce}`. `nonce` must be strictly increasing per trader (all kinds share one counter). The enclave encrypts every receipt to `rpk` and puts it in the trader's mailbox.
Receipt = `{"payload":"<JSON string>","sig":"0x..","signer":"0x.."}` where `sig` signs `keccak256(utf8(payload))` (no EIP-191 prefix) with the enclave key.

### Session keys (one wallet signature)

The wallet signs one `Authorize` message that delegates signing to a browser-generated secp256k1 key. Envelopes signed by the session key carry the authorization:

```json
{"kind":"order","rpk":"0x..","sig":"0x<EIP-712 signature by the SESSION key>",
 "auth":{"session":"0x<session address>","expiry":<unix seconds>,"sig":"0x<Authorize signature by the trader>"},
 "order":{"trader":"0x..", ...}}
```
The enclave accepts an envelope when the signature recovers to the trader, or when all of these hold: `sig` recovers to `auth.session`; `auth.sig` recovers to `trader` over `Authorize(trader, session, expiry)`; `now <= expiry <= now + 7 days`; the session is not revoked. The nonce rule is unchanged (one strictly increasing counter per trader, shared by wallet and session signatures), which is the replay protection. `revoke` `{trader, session, nonce}` marks a session revoked for good; it is signed by the trader, or by the session itself (with its `auth`). Errors: `bad signature`, `bad session signature`, `bad session authorization`, `session expired`, `session expiry too far`, `session revoked`, `stale nonce`. Chain and vault are bound by the EIP-712 domain.

## Master secret and KMS

* Master secret (MS): 32 bytes, created by KMS `GenerateDataKey` and only ever decrypted into the enclave (KMS `CiphertextForRecipient`, a CMS EnvelopedData: RSAES-OAEP-SHA256 key transport, AES-256-CBC content; parsed in Go, BER or DER).
* Derived with HKDF-SHA256 (no salt, 32 bytes each): signer secp256k1 key `info = "darkpool-signer-v1"`, X25519 enc key `info = "darkpool-x25519-v1"`, account salt secret `info = "darkpool-salt-v1"`, snapshot state key `info = "darkpool-state-v1"`.
* State snapshot: `0x01 || nonce(12) || AES-256-GCM(JSON state)` under the state key, AAD = `keccak256("darkpool-state-v1" || chainId(32) || vault(20) || batchId(32) || root(32))`. The host stores it as `s3://<SNAPSHOT_BUCKET>/snapshots/<batchId>.bin` (and a local cache) before `settleBatch`.
* The host stores the KMS `CiphertextBlob` (base64) in SSM SecureString `/nitro-darkpool/ms-ciphertext` and never overwrites it.
* KMS key policy: account root administers the key; the instance role may `GenerateDataKey` / `Decrypt` only when `kms:RecipientAttestation:ImageSha384` (PCR0) is in the allowlist; `kms:Decrypt` without an attestation and every `kms:ReEncrypt*` are denied for all principals. `infra/deploy.sh` keeps the allowlist in SSM `/nitro-darkpool/pcr0-allow` (newest 2 values).
* `--dev` keeps random per-process keys and does not use KMS.

## Crypto (fixed)

* ECIES: X25519 ECDH, HKDF-SHA256 (salt empty, `info = "darkpool-ecies-v1"`, 32 bytes), ChaCha20-Poly1305, no AAD. Blob = `epk(32) || nonce(12) || ciphertext||tag`.
* EIP-712 domain: `{name:"DarkPoolPerp", version:"1", chainId, verifyingContract: Vault}`.
  * `Order(address trader,uint8 side,uint256 price,uint256 size,uint8 tif,uint256 nonce)`
  * `Cancel(address trader,bytes32 orderHash,uint256 nonce)`
  * `Withdraw(address trader,uint256 amount,uint256 nonce)`
  * `Query(address trader,uint256 nonce)`
  * `Authorize(address trader,address session,uint256 expiry)`
  * `Revoke(address trader,address session,uint256 nonce)`
  * `ViewKey(address trader,uint256 version)`: signed by the wallet only, never sent to the enclave. The client derives the trader's X25519 view (reply) key as `HKDF-SHA256(ikm = canonical 65-byte signature, salt empty, info = "darkpool-viewkey-v1", 32 bytes)`, with `version = 1`. RFC 6979 wallets give the same signature every time, so the key is recoverable on any browser (`client/darkpool.js` `deriveViewKey`).
  * `orderHash` = the full EIP-712 digest of the Order.
* Batch digest (signed raw, no prefix, by the enclave secp256k1 key; Vault `ecrecover`s it):
  `keccak256(abi.encode(chainid, vault, batchId, prevRoot, newRoot, blobHash, depositsProcessed, withdrawals))` with `withdrawals` as `(address user,uint256 amount)[]`.
* Account Merkle tree: leaf = `keccak256(abi.encode(address trader, int256 balance, int256 pos, uint256 entry, bytes32 salt))`; leaves sorted by trader address; internal node = `keccak256(min(a,b) || max(a,b))`; an odd node is promoted unchanged; empty tree root = `0x00..00`. `salt` is per account (enclave secret), delivered to the user in the encrypted blob and in `query` replies.
* Batch blob (on chain, in `settleBatch` calldata): `blob = 0x01 || batchId(8, BE) || nAcc(4) || nEv(4) || accCtLen(2) || evCtLen(2) || nAcc x (tag(32) || ct) || nEv x (tag(32) || ct)`, each section sorted by `tag`, no address anywhere. `blobHash = keccak256(blob)` (bytes); `Vault.settleBatch` computes it from the `blob` argument, so the enclave signature binds the blob to the settlement and a batch cannot settle without it. Only accounts and events with a registered view key (`rpk`) are included.
  * Account entry: `tag = keccak256(X25519(enclaveEncSk, rpk) || batchId(8, BE) || "darkpool-blob-tag-v1")`, `ct = ECIES(rpk, pt)`, `pt` = JSON `{batchId, trader, balance, pos, entry, salt}` padded with spaces to 288 bytes (`ct` = 348 bytes). The leaf is recomputed from `pt` and checked with a Merkle proof against `newRoot`. One per account that changed in the batch.
  * Event entry: every receipt the enclave sends a trader (ack = order accepted, fill, cancel including IOC remainder and self-trade/margin cancels, reject, withdraw, revoke; not the `account` query view) is also put in the next batch. `tag = keccak256(X25519(enclaveEncSk, rpk) || batchId(8, BE) || i(4, BE) || "darkpool-event-tag-v1")` where `i` = 0, 1, 2, ... is the trader's event index in that batch; `ct = ECIES(rpk, pt)`, `pt` = JSON `{batchId, i, ev}` padded to 384 bytes (`ct` = 444 bytes), `ev` = the receipt payload (same fields as the mailbox receipt, without the signature). The owner scans `i` from 0 until a tag is missing. A batch is built whenever there is a state change or at least one event (timer 15 s).
  * The owner computes tags as `X25519(rpkSk, enclaveEncPk)` with the public enc key from `/api/config` or the attestation. Tags differ per batch (and per event), so entries cannot be linked to an address or to each other.
  * Find your data: read the `settleBatch` tx calldata from any RPC (the `BatchSettled` event gives the batch and the `blobHash`), check `keccak256(blob) == blobHash`, compute your tags, decrypt. `client/darkpool.js`: `parseBlob`, `blobTag`, `eventTag`, `openMyEntry`, `openMyEvents`.
  * Still visible: the number of account entries and events per batch, batch timing, and deposit/withdrawal addresses and amounts (public Vault calls).

## Fixed test vectors (Go `go test` and JS `client` tests must both pass them)

ECIES (recipient secret key `07` x32, ephemeral secret `09` x32, nonce `03` x12, plaintext `hello dark pool`):
```
recipient_pk = 13be4feaeaf204c7fd3358fc9c00721881d174278128227ec674f37f7fe97b6d
blob         = 57db4b359f23ae5e146e4e2512056704722506348c150c14753d0c933d04d4210303030303030303030303032eca784c467973f9ce57c1c6776c7d691c70174717d3648b0553fedd95cc8a
```
EIP-712 Order (key `01` x32, chainId 31337, vault `0x2222...2222`, order `{side 0, price 60000000000, size 100000000, tif 0, nonce 1}`):
```
trader  = 0x1a642f0e3c3af545e7acbd38b07251b3990914f1
domain  = 823238e6c8df730e1aff25597a8c4d2ec0aaab66537b070e57eaf06503891655
digest  = fd9d43ce6ec5be2f65cb5f09e2c421affe8594142092c8fb396a5db7282586ff
sig     = 87cf80f9c635a865c020326dcf74e9e9b3e5bc1960f4a7fd348efa783fefdd3b680af9a2de7e0dc90c00199896c36627f3d0a758570ce507dc2074dcfc3497bb1b
```
EIP-712 Authorize (trader key `01` x32, session key `02` x32, chainId 31337, vault `0x2222...2222`, expiry 4102444800; same file `docs/vectors/authorize.txt` is read by both test suites; its three lines are the session address, the digest and the trader signature):
```
session = 5050a4f4b3f9338c3472dcc01a87c76a144b3c9c
digest  = 263238f41fb0222544bbb4c4c3f1b5208d0089dfe76a10a451ccb8c2a80675f6
sig     = 8c656116a4f98a68d17c440ece25ebdadc7b2936a51fb7e5055db5d03b10a8203350319a5956eff19294103deeb6fe62fa297f7f357b3d1ba806124eeb83ea7a1c
```
Key derivation (Go only, `docs/vectors/kms-derive.txt`): MS `01` x32 gives
```
signer      = 0d5bbb019592ad08f07422529cedcbf611c4974b
enc_pubkey  = 4f2a38cd3065e7f07b5980d89c1282b8e21b1d6c848ce96bf9a2151331d5f05c
```
Batch digest (chainId 31337, vault `0x2222...2222`, batchId 3, prevRoot `..aa`, newRoot `..bb`, blobHash `..cc`, depositsProcessed 4, withdrawals `[(0x1111...1111, 5000000)]`), also asserted in `forge test`:
```
digest = a62283d695ef7b309f3c5695d68bebefe9f260ee057e952ada98c85450475156
```

## Contracts

* `MockUSDT` (6 decimals, public `mint(to, amount)`, cap 100k per call).
* `EnclaveRegistry.registerEnclave(signer, pcr0[48])` owner only, rejects all-zero PCR0.
* `Vault.deposit(amount)` emits `Deposit(user, amount, depositIndex)`; `settleBatch(batchId, prevRoot, newRoot, depositsProcessed, withdrawals[], blob, sig)` (reverts unless the signature covers `keccak256(blob)`; `BatchSettled` carries `blobHash`, the blob stays in calldata); `resetEpoch()` owner only, testnet only.

## Public HTTP API (host)

`GET /health`, `GET /api/config` (chain id, addresses, signer, enc pubkey; `rpcUrl` only when `RPC_URL` has no path, query or credentials, else `null`), `GET /api/attestation?nonce=`, `GET /api/bands`, `POST /api/rfq`, `POST /api/submit` (`{envelope}`), `GET /api/mailbox/:trader?after=`, `GET /api/batches`, `GET /api/batch/:id/blob` (`{batchId, blob: 0x hex}`, a cache of the calldata; verification must read the chain), `GET /api/index`, `GET /api/klines`, `POST /api/faucet` (`{address}`: the relayer sends a little tBNB for gas if the address has none and mints 10,000 MockUSDT; one claim per address, 200 claims per day; 429 when refused).
