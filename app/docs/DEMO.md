# DarkPool Perp demo: real Nitro Enclave on AWS, opBNB testnet

> **Run record, December 2026.** This file keeps the dated outputs of the first remote runs as evidence (attestation checks, transactions, the scripted user). Most of it was recorded on BSC testnet (chain 97) before the move to opBNB testnet and before persistent KMS keys and snapshots. For current instructions see [docs/DEPLOY.md](../../docs/DEPLOY.md); for the design see [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md).

**Current chain (2026-12-10 on-chain blob release): opBNB testnet (chain 5611).** Vault v2 [`0xD34111EFf2a864F15dd99460540E51E0c87F081f`](https://testnet.opbnbscan.com/address/0xD34111EFf2a864F15dd99460540E51E0c87F081f), EnclaveRegistry [`0x0D239c0273d05DB2596B8040CCdD239474Cc52aF`](https://testnet.opbnbscan.com/address/0x0D239c0273d05DB2596B8040CCdD239474Cc52aF), MockUSDT [`0x3783057D7e77782B44D8724D7205E3cc7ED84fC6`](https://testnet.opbnbscan.com/address/0x3783057D7e77782B44D8724D7205E3cc7ED84fC6), START_BLOCK 232295076, RPC https://opbnb-testnet-rpc.bnbchain.org, explorer https://testnet.opbnbscan.com. Batch blobs (account entries and order events, encrypted and tagged per trader) go in `settleBatch` calldata. The sections below describe the earlier BSC testnet runs (chain 97) and stay as a record.

Deploy command for the opBNB contracts (same CIDR/certificate placeholders as below):

```bash
APP_DIR=../app ALLOWED_CIDR=<CIDR_1>,<CIDR_2> \
  CERTIFICATE_ARN=arn:aws:acm:ap-northeast-1:<TARGET_ACCOUNT_ID>:certificate/<CERT_ID> DOMAIN_NAME=your-domain.example \
  RPC_URL=https://opbnb-testnet-rpc.bnbchain.org CHAIN_ID=5611 \
  VAULT_ADDRESS=0xD34111EFf2a864F15dd99460540E51E0c87F081f REGISTRY_ADDRESS=0x0D239c0273d05DB2596B8040CCdD239474Cc52aF \
  USDT_ADDRESS=0x3783057D7e77782B44D8724D7205E3cc7ED84fC6 START_BLOCK=232295076 \
  ./deploy.sh
```
Remote e2e on opBNB: `NETWORK=opbnb HOST_URL=https://your-domain.example EXPECT_PCR0=<PCR0> ./scripts/e2e-remote.sh` (uses `.run/addresses-opbnb.env`).


Run of 2026-12-09 (18:58-19:02 UTC, after the final-check fixes B1-B4; first passing run 18:36-18:40 UTC). The matching engine runs inside an AWS Nitro Enclave (not `--dev`, `mock:false`). The host (untrusted) and a market maker run on the parent instance. Contracts are on BSC testnet (chain 97). Everything is reached through an internet-facing ALB protected by AWS WAF, which only allows the owner's egress ranges.

**URL: https://your-domain.example** (HTTPS on the ALB; `http://` answers 301 to `https://`)
Only reachable from `<CIDR_1>` and `<CIDR_2>` (the deployer's egress, see "Changing ALLOWED_CIDR on a new network").

| | |
|---|---|
| AWS | account <TARGET_ACCOUNT_ID>, region ap-northeast-1, stack `NitroDarkpool` (`infra/` in this repo) |
| Instance | replaced on every deploy (`NitroDarkpool.InstanceId` in `infra/cdk-outputs.json`), m6i.xlarge, enclave 2 vCPU / 1536 MiB, CID 16 |
| Vault | [`0xbF68C1613130Ae55D6aEE7AEdf081C822a081003`](https://testnet.bscscan.com/address/0xbF68C1613130Ae55D6aEE7AEdf081C822a081003) |
| EnclaveRegistry | [`0x2FA5DF9E6720e4a85bcE8D7aF0807c4A068695bE`](https://testnet.bscscan.com/address/0x2FA5DF9E6720e4a85bcE8D7aF0807c4A068695bE) |
| MockUSDT | [`0x8E4D2A5c9dFa8d13e43D1eC0AcafDEbd6B8a2d7C`](https://testnet.bscscan.com/address/0x8E4D2A5c9dFa8d13e43D1eC0AcafDEbd6B8a2d7C) |
| Registered enclave signer | **`0xb3108d8052d7ae9be8f646acfb26c883536c7bf4`**, derived from the KMS-sealed master secret, so it survives enclave restarts and redeploys. PCR0 at registration `3d6ab629b65f942a2e30e4219d65ca2eb2fe53d14f5ffd8567156e90354bb23397595489423d6c4793a10b7fcd6ff455`, registration tx [0xad835cb9…c1f5](https://testnet.bscscan.com/tx/0xad835cb91991eaf1d793a50385c363b6a19d73820d3ed21b22ab37e7daaac1f5). The last per-instance signer 0x7525…e57b is revoked (tx 0x2cdcad19…41ea), as are all earlier ones. It is the **only** active signer in the Registry (see "Registry signers") |
| Relayer (pays gas only) | `0x<RELAYER>`, 0.0290 tBNB left |
| Market maker | `0x<MM>`, 0.0199 tBNB left |
| Owner / deployer | `0x<DEPLOYER>`, 0.1183 tBNB left |

The contracts from the earlier testnet deploy were reused; nothing was redeployed.

## K-line chart (index price, not trades)

The page's top card is a candlestick chart of the **BTC index price**, the same Binance BTCUSDT price the host feeds the enclave as mark/index. It is not a chart of trades: a dark pool publishes no trade tape, and drawing executed prices would leak exactly what the pool hides (when fills happen, at what price, and by inference the hidden book).

- Host (`host/klines.js`): folds each 3 s index tick into 1m / 5m / 15m / 1h OHLC bars (1500 bars kept per interval). At boot it backfills 500 bars per interval from Binance's public `GET /api/v3/klines` (4 calls total, 5 s timeout each; failure only leaves the chart short). Random-walk fallback prices are not charted. Endpoint: `GET /api/klines?interval=1m|5m|15m|1h&limit=1..1500`. The page polls it every 3 s for the current bar.
- Frontend: TradingView lightweight-charts 4.2.3 (Apache-2.0), vendored as `frontend/vendor/lightweight-charts.js` with its LICENSE, served by the host (no CDN). Interval buttons and a dark/light toggle (defaults to the OS preference).
- Own fills only: arrows mark fills from the user's own receipts, which the browser decrypts locally with its reply key. They are stored in this browser's localStorage (per chain + vault + address) and never sent anywhere. Nobody else's fills exist in the browser, so none can be drawn.
- Test: `cd host && npm test` (`host/test/klines.test.js`).

Enclave and contracts were not changed for the chart. The redeploy for this feature replaced the instance, so the enclave key changed: new signer `0x79f243c8…f2ca` was registered, old signer `0xd1e8…c3f3` was revoked.

## Wallet, faucet and session key

* **Reload keeps the connection.** On load the page calls `eth_accounts` (no popup) and restores the account if the wallet already authorized the site. It follows `accountsChanged` and `chainChanged`. Only the Disconnect button forgets the connection. The X25519 reply key, the session key and your fill markers live in `localStorage`; the receipts come back because the page replays the mailbox and decrypts it again.
* **Faucet.** A new wallet has no tBNB, so the old "Faucet mint" (a wallet transaction calling `MockUSDT.mint`) could not pay gas and failed with the opaque `could not coalesce error`. The button now calls `POST /api/faucet`: the host relayer sends 0.003 tBNB if the wallet holds less, and mints 10,000 test USDT. One claim per address, 200 per day, no wallet prompt.
* **One signature.** Connect asks the wallet for one EIP-712 `Authorize` signature that delegates to a browser-generated session key (valid 24 h). Orders, cancels, account queries, position close and withdraw requests are then signed by the session key without opening the wallet. Wallet prompts remain only for on-chain transactions: `approve` (once, unlimited allowance for the test token) and `deposit`. Re-authorize rotates the key (the old one is revoked); Revoke makes the enclave refuse the key from then on. The wire format and test vectors are in `CONTRACT.md`. The enclave changed (session verification), the contracts did not. `scripts/e2e-user.js` also checks that the enclave refuses an expired session, a forged session signature, an authorization not signed by the trader, a replayed envelope and a revoked session.

## Persistent enclave keys (KMS)

The enclave derives its signer and encryption key from a master secret sealed by a KMS key that only releases it to an attested enclave with an allowlisted PCR0 (details in the README and `CONTRACT.md`). Consequences for operating the demo:

* Restarting the enclave or replacing the instance keeps the signer, so nothing is registered or revoked on chain. The book and balances are restored from the encrypted per-batch snapshot in S3 (checked against the on-chain root), so `Vault.resetEpoch()` is only a manual fallback when no valid snapshot exists (`/health` shows `awaitingReset` and `restoreError`). Events after the last settled batch (up to about 15 s) are lost.
* The enclave image builds reproducibly: two fresh instances built PCR0 `3d6ab629…f455` for the same code.
* A code change gives a new PCR0. `infra/deploy.sh` appends it to the allowlist (SSM `/nitro-darkpool/pcr0-allow`, newest two kept) and redeploys the key policy; the enclave keeps retrying until KMS allows it. `/health` shows `"keys":"ready"` once it has the secret; until then the enclave answers nothing but `info`.
* An image that is not allowlisted gets `AccessDeniedException` from KMS and serves nothing (`/api/config` 503).

## One-command deploy and destroy

From `infra/`. Credentials: any AWS profile that can deploy the stack (`AWS_PROFILE=<profile>`).

```bash
APP_DIR=../app ALLOWED_CIDR=<CIDR_1>,<CIDR_2> \
  CERTIFICATE_ARN=arn:aws:acm:ap-northeast-1:<TARGET_ACCOUNT_ID>:certificate/<CERT_ID> DOMAIN_NAME=your-domain.example \
  VAULT_ADDRESS=0xbF68C1613130Ae55D6aEE7AEdf081C822a081003 \
  REGISTRY_ADDRESS=0x2FA5DF9E6720e4a85bcE8D7aF0807c4A068695bE \
  USDT_ADDRESS=0x8E4D2A5c9dFa8d13e43D1eC0AcafDEbd6B8a2d7C START_BLOCK=147508602 \
  ./deploy.sh        # about 6 min (CloudFormation 337 s, script 368 s on the final run)

./destroy.sh         # about 5 min, removes everything in the stack
```

After every deploy that replaces the instance (any change to the app source or env), the enclave is new: new keys, empty state, new PCR0. Then run the owner steps and the remote e2e from this repo:

```bash
PCR0=$(aws ssm get-parameter --name /nitro-darkpool/pcr --profile <profile> \
        --region ap-northeast-1 --query Parameter.Value --output text | jq -r .PCR0)
HOST_URL=https://your-domain.example EXPECT_PCR0=$PCR0 \
  ./scripts/e2e-remote.sh
# = resetEpoch if the host waits for it, verify attestation, register signer, scripted user flow. Exit 0 = pass.
node scripts/revoke-enclave.js 0x<old signer>   # optional: revoke the replaced enclave (env from .run/addresses-bsc.env + OWNER_KEY)
```

Stack wallets (addresses and balances only, keys stay in Secrets Manager): `cd ../infra/verify && MNEMONIC_FILE=~/.nitro-darkpool/deployer.mnemonic AWS_PROFILE=<profile> node stack-wallets.mjs [--fund relayer=0.03,mm=0.02]`. `--fund` refuses to leave the deployer below 0.03 tBNB.

## Attestation check (real enclave, off-instance)

`node scripts/verify-attestation.js --host <URL> --pcr0 <PCR0 from SSM>` on the Mac, against the pinned AWS Nitro root (`scripts/aws-nitro-root-g1.pem`). Output of the final run (the same checks run again inside `register-enclave.js` before it registers):

```
PASS  COSE_Sign1 parses  [module_id=i-<INSTANCE_ID>-enc<ENCLAVE_ID> digest=SHA384]
PASS  digest is SHA384
PASS  COSE alg is ES384 (-35)  [alg=-35]
PASS  COSE signature verifies with leaf certificate
PASS  root is the pinned AWS Nitro root CA  [641A0321A3E244EFE456463195D606317ED7CDCC3C1756E09893F3C68F79BB5B]
PASS  cabundle[0] equals the trusted root
PASS  certificate chain leaf -> root verifies (valid at attestation time)  [5 certs, timestamp 2026-12-09T18:59:22.738Z]
PASS  PCR0 is non-zero  [a0663a7bfafba4d59a84d0aacf682fe845213eea74f69f8bfa7310fdb3c82a57d02ef58d566ce5d5730ed2918b7a7708]
PASS  PCR0 matches expected
PASS  nonce echoed
PASS  public_key is a 65-byte secp256k1 key (signer)  [0xd1e8e9c1902546e1f51bb385b724f8fde97bc3f3]
PASS  signer matches host-reported signer_address
PASS  user_data equals enc pubkey
RESULT: VERIFIED  pcr0=a0663a7bfafba4d59a84d0aacf682fe845213eea74f69f8bfa7310fdb3c82a57d02ef58d566ce5d5730ed2918b7a7708 signer=0xd1e8e9c1902546e1f51bb385b724f8fde97bc3f3
```

`/api/attestation` returns `"mock": false`. The expected PCR0 is the one `nitro-cli build-enclave` recorded on the instance (SSM `/nitro-darkpool/pcr`): `{"PCR0":"a0663a7b…7708","PCR1":"4b4d5b36…a493","PCR2":"40305494…72b5"}`. The enclave runs without `--debug-mode`.

## On-chain transactions of the passing run

Final run (instance `i-<INSTANCE_ID>`). Every hash read back with status 1 (`verify/tx-status.mjs` in the infra repo). Full log: `docs/e2e-remote-run.log`.

| Step | Tx |
|---|---|
| Vault.resetEpoch (host was waiting: old root 0x2b9b6d5f…, nextBatchId 13) | [0x4f554a4a…9a1c7](https://testnet.bscscan.com/tx/0x4f554a4a82cba595642866530279eac647fc7ded0845527b01b36ff78939a1c7) |
| EnclaveRegistry.registerEnclave(0xd1e8…c3f3, PCR0 a0663a7b…) | [0x26da4cae…02ea5](https://testnet.bscscan.com/tx/0x26da4cae22f555e03c3817d153de844fec3b2069aceaeba279c69f94b6302ea5) |
| settleBatch 13 (replayed deposits) | [0x33e82b65…6b253](https://testnet.bscscan.com/tx/0x33e82b654e7cc00f844da9e6db32c797851d33a11bfad6a05182f9b01f16b253) |
| User deposit 5000 USDT | [0x71fc51fb…601f8](https://testnet.bscscan.com/tx/0x71fc51fb35b90102fee5603ef4f91fb8ab2534289b4631ca2ffd90f9aff601f8) |
| settleBatch 14 (deposit + fill; the user's Merkle proof is checked against this root) | [0x3b67af14…ff92a](https://testnet.bscscan.com/tx/0x3b67af14b2dbe23aea0b032c75fa06953c26746942dbd35b4fff98702c3ff92a) |
| settleBatch 15 = **withdraw**, Vault pays 1000 USDT to the user | [0xb4674263…84aee](https://testnet.bscscan.com/tx/0xb467426344982f8be04e5909e70a1f3d76458edaaad843daf84edf51b0484aee) |
| settleBatch 16, 17 (the headless B1 check: fill, then Close position) | [0xd9b0b0dc…f6f85](https://testnet.bscscan.com/tx/0xd9b0b0dc52c3554a167f36a6ad2a086759631908284b8d91170bcc9ec36f6f85), [0x340bffd7…de413](https://testnet.bscscan.com/tx/0x340bffd742e76e6d194c49ed65d77133724c3ddf0cc45306ec0e3d575ddde413) |

Revocations (owner):

| Signer | Why | Tx |
|---|---|---|
| `0x2322246d57fb295e328b8b5232bb6ed64dca630e` | mock (`--dev`) signer, PCR0 48 x `0x4d`, registered by the earlier local-enclave chain-97 run (block 147509359); found by the final check | [0x38618e05…2c6f2](https://testnet.bscscan.com/tx/0x38618e05180ba86aa53e4106ed055437e6f9630e0a1bac0bc5ea283de5f2c6f2) |
| `0xf3ccb83e495b3e08ed6f5aacdc9fd71aac086bec` | replaced instance (round 2, first deploy) | [0xb7c780e8…a7f7d](https://testnet.bscscan.com/tx/0xb7c780e8ecf1ed8eb70fab27d08695923f3140a0fb82558fe9da763c42ba7f7d) |
| `0x97c71e9be066d5edc0a04795062fc032d17a66fd` | replaced instance (first passing run) | [0x3140976d…f4a17](https://testnet.bscscan.com/tx/0x3140976d35e8e491cbcb0a763c661ea333a0eb5920ad1b1214bacbdf446f4a17) |

### Registry signers

`node scripts/list-enclaves.js` (reads every `EnclaveRegistered`/`EnclaveRevoked` log since the deploy block, then `isEnclave`):

```
0x2322246d57fb295e328b8b5232bb6ed64dca630e active=false pcr0=0x4d4d4d4d4d4d4d4d...
0xf3ccb83e495b3e08ed6f5aacdc9fd71aac086bec active=false pcr0=0xd5c91c8487807254...
0x97c71e9be066d5edc0a04795062fc032d17a66fd active=false pcr0=0x69968456c0a7be3c...
0xd1e8e9c1902546e1f51bb385b724f8fde97bc3f3 active=true  pcr0=0xa0663a7bfafba4d5...
```

Earlier passing run (instance `i-<INSTANCE_ID>`, 18:36 UTC): resetEpoch [0x3bbca9cb…0837e](https://testnet.bscscan.com/tx/0x3bbca9cba74faecad760d1b3d813ac0282148891dc7edc4aa521224f34b0837e), register [0x37d50aa5…f636c](https://testnet.bscscan.com/tx/0x37d50aa53a1184cb5a42c3837b807cc8c708f9802b18241bf1e1d989f13f636c), deposit [0x7a0bec57…d0b44](https://testnet.bscscan.com/tx/0x7a0bec57da199678ab311bd80795bdb58988577f4be4c97b353244713e8d0b44), settleBatch 3-7 [0x2d88c29f…932ca](https://testnet.bscscan.com/tx/0x2d88c29f49dec99f7e4b53aa7bd6d1ad9e99b2f4504cf4fb60784b979d4932ca) [0xd8881bdd…425c6](https://testnet.bscscan.com/tx/0xd8881bdd748277f0f1e89b64a3b54154e9a5cb87ad28409972d0ae749da425c6) [0xd852a63d…44762](https://testnet.bscscan.com/tx/0xd852a63d230f60ea3044a3472efdc6f754a833863ea668fc9ea7c44293e44762) [0xfa554919…a9a13](https://testnet.bscscan.com/tx/0xfa554919daf2345b0ebde5dd2602c6ab688fdd8fa083a6c01cd0cb93c6ca9a13) [0xd54a53bc…c5bef](https://testnet.bscscan.com/tx/0xd54a53bc59f8d9c1dd9c7d096a2e9fb80e964c6f19e38bea70c5ada79b2c5bef) (withdraw), relayer/MM funding [0xb01f72ad…81292](https://testnet.bscscan.com/tx/0xb01f72ad7732a8a48cd1d8a9c198738c6988a535eb7ae9d76e7c146595381292) [0xc6f95468…c4d68](https://testnet.bscscan.com/tx/0xc6f95468aed46ecaa50f04199029264699f07f019a92e3a7e282a6a716fc4d68).

Scripted user output of the final run through the ALB (`scripts/e2e-user.js`, the same client lib the page uses):

```
PASS attestation verified (COSE + chain) pcr0=a0663a7bfafba4d5... signer=0xd1e8e9c1902546e1f51bb385b724f8fde97bc3f3
PASS signer is registered in EnclaveRegistry
PASS faucet mint + deposit 5000 USDT (tx 0x71fc51fb35b90102fee5603ef4f91fb8ab2534289b4631ca2ffd90f9aff601f8)
PASS enclave credited the deposit, receipt signature valid
PASS liquidity bands {"bid":{"p10":"med","p50":"high"},"ask":{"p10":"med","p50":"high"}}
PASS RFQ 0.1 BTC buy answered: full (signed)
PASS RFQ 1000 BTC buy answered: partial (signed)
PASS encrypted GTC order accepted, ack receipt seq=91 sigOk=true
PASS order cancelled
PASS fill receipt: bought 10000000 (1e-8 BTC) @ 50925553084, pos 10000000, signature valid
PASS my balance/position verified: Merkle proof against on-chain root 0x88003775df1bd06a... (batch 14)
PASS per-user blob decrypts with my view key and matches the committed leaf
     batch 14 tx 0x3b67af14b2dbe23aea0b032c75fa06953c26746942dbd35b4fff98702c3ff92a root 0x88003775df1bd06a198ace282d918e5db43b3a649febdf98e4fe765806923382
     batch 13 tx 0x33e82b654e7cc00f844da9e6db32c797851d33a11bfad6a05182f9b01f16b253 root 0x8f375aa88f7cdd25d6a7833f3bffd48bd441cb71f22cdf31e115b3e0b440c87c
PASS position closed @ 50903944234, balance 24997839115
PASS withdraw 1000 USDT queued (queued_for_next_batch)
PASS withdrawal paid on chain: wallet USDT +1000000000
PASS final enclave balance 23997839115
E2E USER OK
REMOTE E2E PASSED
```

(The user's balance is about 25,000 USDT because the earlier epochs' deposits of this test address were replayed after `resetEpoch`; see Known gaps.) The index price is live Binance BTCUSDT (~50,9xx), fed by the host.

## 5-minute demo script for judges

Needs MetaMask on a network in the allowed ranges and ~0.005 tBNB on the account (faucet, or send from the deployer).

1. **Open the URL** (0:00). The header shows the live index ("binance"). The *Public liquidity bands* card shows only med/high per side with "enclave signature valid": the market maker's hidden book is visible only as coarse bands. The *Batches* table lists settled batches; each tx links to BscScan.
2. **Fetch attestation** (0:30). Green "REAL Nitro attestation (mock:false)", PCR0 and signer. Say: the full COSE signature and certificate chain to the AWS Nitro root were checked off-instance by `scripts/verify-attestation.js` (show the output above), and the same signer is registered with that PCR0 in the EnclaveRegistry (BscScan link of the register tx). The page shows; the script verifies.
3. **Connect MetaMask** (1:00). The page adds/switches to BSC Testnet (chain 0x61). Pill shows "chain 97".
4. **Faucet mint 1000, then Deposit to Vault** (1:30). Two MetaMask txs. After ~5 s *My account* shows balance 1,000 USDT: the deposit is public on chain, the balance now lives only in the enclave.
5. **RFQ** (2:15): ask 1 BTC buy -> "full (signed)", 1000 BTC -> "partial". Nobody learns the book.
6. **Place an encrypted order** (2:45): Buy, 0.01 BTC, IOC, empty price (index +0.2%). MetaMask asks for an EIP-712 signature; the browser encrypts it to the enclave key (ChaCha20-Poly1305) and the host sees only ciphertext. The log shows the ack and a `FILL taker buy 0.0100 BTC ... (sig ok)` receipt signed by the enclave. *Query account* shows the position.
7. **Check Merkle proof** (3:30): right after a fill the page says "batch N pending on chain, retry in ~10 s" (the enclave built the batch, the relayer tx is not mined yet). Click again ~10 s later: leaf recomputed in the browser, root equals `Vault.stateRoot` on chain, proof true, own encrypted blob decrypts. Click the newest batch tx on BscScan: only a root and a blob hash are public.
8. **Close position** (4:15): one click sends the opposite IOC. Then **Withdraw 100**: the enclave signs it, the next batch pays it, wallet USDT rises (log line + BscScan batch with 1 withdrawal).

Talking points: the relayer only pays gas and cannot forge a batch: the Vault accepts only batches signed by a signer in the EnclaveRegistry, and the only active signer is this enclave's (`list-enclaves.js` above). The owner registers a signer only after the off-chain attestation check; the chain does not verify attestations itself. The live Registry rejects an all-zero PCR0 (`--debug-mode`); rejecting the `--dev` mock pattern is fixed in source but not deployed, so tonight that protection is the owner's revocation, not the contract.

## Changing ALLOWED_CIDR on a new network

The WAF IP set and the ALB security group both come from `ALLOWED_CIDR` (comma list, /16 to /32; 0.0.0.0/0 is refused by the stack). To allow a new network:

1. Find the network's public egress: open https://checkip.amazonaws.com on that network. On some networks the egress differs per destination region (Tokyo connections came from `<CIDR_2>`, checkip showed `<CIDR_1>`), so if the page times out, read the source IP from CloudTrail `sourceIPAddress` of an API call you made to ap-northeast-1.
2. Re-run the deploy command above with `ALLOWED_CIDR=<new-ip>/32,<other>` (keep the other variables). Caveat: the current stack hashes the chain env and app source into the instance id, not `ALLOWED_CIDR`, so a CIDR-only change updates the SG and WAF in place in about 1 minute and keeps the enclave, its keys and the registered signer. Changing anything else replaces the instance (then run `e2e-remote.sh` again). The in-place CIDR update follows from how the stack is built; it was not run tonight.

## Cost and destroy

m6i.xlarge in Tokyo ~$6/day, ALB ~$0.6/day, WAF web ACL + 1 rule ~$0.2/day: **about $7/day** while running. tBNB use: about 0.0002 tBNB per settled batch at the 1 gwei floor; batches happen only on state changes. Stop all AWS cost with `./destroy.sh` in the infra repo (about 5 min). The chain contracts stay; a later deploy needs `resetEpoch` (the host waits for it and `e2e-remote.sh` does it).

## Frontend QA status

Fixed in app commits `200eb5c` (host static files + frontend), with later host fixes in `44e7c5c` and the following commit:

| Bug | Status |
|---|---|
| 1 host served static files as a JSON Buffer (page never loaded) | fixed (`send()` passes Buffers through); page loads through the ALB, `text/html` |
| 2 raw TypeErrors before Connect | fixed: "Connect wallet first" (seen in the headless check) |
| 3 blob unreadable after reload | fixed: reply key kept in `localStorage` per chain + vault + address, so old receipts and blobs stay readable |
| 4 bad number input / 0-amount mint | fixed: "enter a positive number" for amounts, sizes and RFQ |
| 5 ack then REJECT reads as accepted | fixed: ack says "margin checked next", reject says "order NOT accepted" with the order hash |
| 6 no Close position button | fixed: *Close position* sends an IOC on the opposite side for `abs(pos)` |
| 7 tick() swallowed host errors | fixed: header pill shows "host unreachable" |
| 8 batch tx not a link on local chains | fixed (optional): links to `/api/batch/<id>/blob` off chain 97 |
| 9 inputs cut off | fixed: auto-width selects, wider price input |

The tester's "Not checked" items, confirmed on the deployed URL (previous instance i-<INSTANCE_ID>, same frontend apart from B1/B4) with headless Chromium (`verify/ui-check.cjs` in the infra repo, the tester's Playwright install; screenshots `docs/demo-shots/remote-01-load.png`, `remote-02-connected-attestation.png`): page 200 `text/html`; index "50,838.04 (binance)"; bands signed; with a wallet that does not know chain 97, the page called `wallet_addEthereumChain` with `{chainId 0x61, "BSC Testnet", tBNB, rpc https://bsc-testnet.publicnode.com, explorer https://testnet.bscscan.com}` and then showed "chain 97"; the attestation panel shows "REAL Nitro attestation (mock:false)" with PCR0 `69968456…37be` and signer `0x97c7…66fd`; all five batch rows link to `https://testnet.bscscan.com/tx/<hash>`; no page errors, no 4xx/5xx. Bugs 2-9 were not re-clicked in a full browser flow after the fix (the headless check is read-only, no transactions); the same code paths passed in the scripted e2e.

## Fixes made during this integration (app repo)

- Final check (round 4, app commit `58fa3cd`): **B1** Check Merkle proof right after a fill showed red false plus `TypeError ... reading 'find'` (batch not mined, blob 404); now shows "batch N pending on chain, retry in ~10 s" (confirmed in headless Chromium through the ALB: first click "batch 16 pending on chain", ~20 s later all true and the blob decrypts; no log errors, no 4xx; `docs/demo-shots/b1-verify-*.png`). **B2** mock signer revoked (above); `contracts/src/EnclaveRegistry.sol` now also rejects a PCR0 of 48 identical bytes (the `--dev` mock pattern), forge `testRegistryRejectsMockPcr0` passes (9/9). **Fixed in source only: the live Registry `0x2FA5…95bE` was not redeployed**, so on chain the protection is the revocation. `register-enclave.js` refuses mock enclaves on any chain but 31337 and registers a fixed dev marker PCR0 on anvil; `e2e-bsc-testnet.sh` (mock enclave on chain 97) is marked retired. **B3** `/health` returns only errors from the last 60 s (now `"errors":[]`). **B4** withdraw-too-large shows `fmtUsd` USDT instead of raw e6.

- `scripts/verify-attestation.js`: real NSM documents use an indefinite-length CBOR map; the decoder rejected them. Now supported, plus a unit test.
- `host/server.js`: (a) a fresh enclave waits for `resetEpoch` instead of configuring onto a stale non-zero root (`/health` shows `awaitingReset`); (b) a `settleBatch` tx that the public RPC accepted and then dropped stalled every later batch forever (first attempt this round: batch 3 tx `0x9af23d59…` never appeared on chain). The host now sends legacy txs with a 1 gwei floor and resends when a tx is not mined within 90 s.
- `scripts/register-enclave.js` registers the PCR0 read from the verified document and checks `EXPECT_PCR0`; new `reset-epoch.js`, `revoke-enclave.js`, `e2e-remote.sh`; `e2e-user.js` tolerates a balance replayed from earlier deposits.
- Infra repo: `START_BLOCK`/`INDEX_MODE` passed to the host, `.run/` and mnemonics excluded from the S3 asset (`.run/bsc-keys.json` holds test keys), instance construct id hashed from user data so a new app source replaces the instance and cfn-signal targets the right resource.

## Known gaps

- **resetEpoch (manual fallback when no valid snapshot exists) loses the old epoch's trading state.** Replayed deposits restore deposited amounts only, so test addresses that traded before carry inflated or deflated balances (the e2e user shows ~19,993 USDT). Testnet escape hatch only, as documented in Vault.sol.
- **Every instance replacement = new enclave, new PCR0, new signer.** PCR0 is not reproducible (the EIF is built on the instance). The owner must re-run `e2e-remote.sh` (register) and revoke the old signer (`revoke-enclave.js`, check with `list-enclaves.js`). All signers ever registered on the live Registry were checked; only the live enclave is active.
- **Registry mock-PCR0 check is not live** (source fix only, contract not redeployed). Local `scripts/e2e-local.sh` was not re-run after the register-enclave change (it now registers a dev marker PCR0 on anvil).
- **Public RPC reliability.** One relayer tx was silently dropped by publicnode; the resend path was added, but was not itself exercised in the passing run: the host journal shows 0 "not mined" resends and batches 3-7 settled on the first send.
- **WAF blocking** from a non-allowed IP was not tested from outside (no second network); the SG also blocks at TCP level.
- **Plain HTTP** on the ALB; MetaMask works with it, but there is no TLS.
- **MetaMask itself** (popups, real signing UI) was not exercised; the browser check used a read-only injected provider. Safari/Firefox not checked.
- **Market maker funds**: 500,000 MockUSDT deposit and 0.02 tBNB; it requotes every 5 s (orders do not create batches, fills do).
- The demo trust shortcuts from E2E-LOCAL.md still apply: host-fed index price and deposit forwarding, no funding/ADL, no on-chain attestation verification.

## UI feedback and order sizing

* Every button shows a spinner and an in-progress label, is disabled while it runs, and ends in a toast (success or a plain-language error with the raw error under "Details"). Transactions report each stage: wallet confirmation, submitted (BscScan link), confirmed, credited by the enclave.
* Deposit, Withdraw and Place order are disabled with a reason when the amount is empty, zero, above the wallet balance or available margin, or below the minimum order size (`minSizeE8` from `/api/config`, 0.001 BTC).
* The order amount can be entered in BTC or USDT. USDT is converted at the limit price if one is set, otherwise at the current index price, and rounded down to 1e-8 BTC. The enclave still receives a size in BTC; the preview shows the exact size, notional and 10x margin before sending.
* A withdrawal shows Queued, then Paid with the batch transaction.
* Re-authorize signs the new session key before revoking the old one, so a rejected signature keeps the current session.
