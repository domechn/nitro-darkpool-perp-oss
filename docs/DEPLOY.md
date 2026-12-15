# Deploy and operate

End-to-end guide: contracts on opBNB testnet, the AWS stack with a real Nitro Enclave, first registration, and day-to-day operation. For a local run without AWS see [Run locally](../README.md#run-locally).

- [Prerequisites](#prerequisites)
- [1. Deployer key](#1-deployer-key)
- [2. Deploy the contracts](#2-deploy-the-contracts)
- [3. Deploy the stack](#3-deploy-the-stack)
- [4. Register the enclave and run the remote e2e](#4-register-the-enclave-and-run-the-remote-e2e)
- [5. Verify the attestation yourself](#5-verify-the-attestation-yourself)
- [Operating the deployment](#operating-the-deployment)
- [Destroy](#destroy)
- [Test the stack alone (stub app)](#test-the-stack-alone-stub-app)
- [Update the pinned Node.js](#update-the-pinned-nodejs)

## Prerequisites

- A **non-production** AWS account and a Region with Nitro Enclaves and `m6i.xlarge` capacity (default `ap-northeast-1`), with AWS CDK bootstrapped in it.
- AWS CLI v2, Docker, Go 1.24+, Node.js 26.15.0 (`.nvmrc`), `jq`.
- An IAM identity that can deploy the stack (VPC, EC2, ELB, WAF, KMS, S3, SSM, Secrets Manager, IAM roles).
- Optional: an ACM certificate in the same Region and a host name for HTTPS.

## 1. Deployer key

The contract owner key lives outside the repository in `~/.nitro-darkpool/`: `deployer.mnemonic` (BIP-39, path `m/44'/60'/0'/0/0`) is used first, then `deployer.key` (hex). `node app/scripts/testnet-key.js` resolves it, or generates a fresh testnet-only key, and prints only the address. Fund that address with test BNB on opBNB testnet.

Use a key that holds nothing of value. Never commit anything from `~/.nitro-darkpool/` or `app/.run/`.

## 2. Deploy the contracts

From `app/`, compile with the Foundry image and deploy `MockUSDT`, `EnclaveRegistry` and `Vault`:

```bash
cd app
docker run --rm -v "$PWD:/w" -w /w/contracts --entrypoint forge ghcr.io/foundry-rs/foundry:latest build
(cd scripts && npm ci)
NETWORK=opbnb node scripts/deploy-bsc-testnet.js   # writes .run/addresses-opbnb.env
```

The scripts default to BSC testnet (chain 97); `NETWORK=opbnb` selects opBNB testnet (chain 5611). `.run/addresses-opbnb.env` holds `CHAIN_ID`, `RPC_URL`, the three addresses, `START_BLOCK` and `OWNER`; the next steps read it.

To reuse the contracts this repository was tested with, see [opBNB testnet contracts](../README.md#opbnb-testnet-contracts).

## 3. Deploy the stack

```bash
cd infra
set -a; . ../app/.run/addresses-opbnb.env; set +a
AWS_PROFILE=<profile> REGION=ap-northeast-1 \
ALLOWED_CIDR=<your egress CIDR>[,<cidr>] \
CERTIFICATE_ARN=<ACM certificate ARN> DOMAIN_NAME=<host name on the certificate> \
INSURANCE_ADDRESS=$OWNER \
EXPECT_PCR0=<PCR0 of your own build> \
./deploy.sh                 # about 6 minutes
```

`deploy.sh` runs `npm ci` and `cdk deploy`. The instance builds the enclave image (EIF) at boot and writes its PCR values to SSM `/nitro-darkpool/pcr`. If that PCR0 is not yet in the KMS key policy, `deploy.sh` compares it with `EXPECT_PCR0`. If they match, it appends the PCR0 to SSM `/nitro-darkpool/pcr0-allow` (keeping the newest `PCR0_KEEP`) and deploys again. If they differ, it stops without allowlisting anything. The enclave keeps retrying KMS until it is allowed; `/health` reports `"keys":"ready"` once it has its master secret.

The instance is untrusted, so the PCR0 it reports is not evidence on its own: a compromised instance can report the PCR0 of any image. Build the image yourself from the same commit on a linux/amd64 machine with Docker and `nitro-cli` (any Nitro Enclaves-enabled EC2 instance you control works):

```bash
cd app
docker build -t darkpool-enclave:latest enclave/
nitro-cli build-enclave --docker-uri darkpool-enclave:latest --output-file /tmp/e.eif | jq -r .Measurements.PCR0
```

The build is reproducible, so the result must equal the instance's value. If you cannot build it, `TRUST_INSTANCE_PCR0=1` makes `deploy.sh` accept the instance's PCR0. That is a trust shortcut: you then trust the freshly created instance at the time of the deploy.

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_CIDR` | the /24 around your public IP | Comma-separated IPv4 CIDRs, /16 to /32, admitted by the ALB security group and the WAF. `0.0.0.0/0` is rejected. |
| `CERTIFICATE_ARN` | none | Adds an HTTPS listener on 443 and turns 80 into a 301 redirect. Without it the ALB serves plain HTTP on 80. |
| `DOMAIN_NAME` | none | Used only for the `Url` output. Point its DNS at the `AlbDns` output. |
| `REGION` | `ap-northeast-1` | Stack Region. |
| `AWS_PROFILE` | default credential chain | AWS CLI profile. |
| `RPC_URL`, `CHAIN_ID` | `https://opbnb-testnet-rpc.bnbchain.org`, `5611` | Chain the host talks to. |
| `VAULT_ADDRESS`, `REGISTRY_ADDRESS`, `USDT_ADDRESS` | none, required | Contract addresses. The host exits without them, so the deploy fails by design. |
| `START_BLOCK` | head minus 5000 | First block scanned for `Deposit` events. |
| `INSURANCE_ADDRESS` | none | The deployer address; its Vault deposit is the insurance fund. |
| `INDEX_MODE` | `binance` | Index price source of the host. |
| `RELAYER_SECRET_ARN` | generated | Reuse an existing Secrets Manager secret as the relayer key. |
| `REPLACE_INSTANCE` | none | Any new token forces a new instance with unchanged code. |
| `PCR0_KEEP` | `2` | How many PCR0 values the KMS key policy keeps allowlisted. |
| `EXPECT_PCR0` | none | PCR0 of your own build. Required before `deploy.sh` allowlists a new PCR0. |
| `TRUST_INSTANCE_PCR0` | none | `1` accepts the PCR0 the instance reports when `EXPECT_PCR0` is not set (trust shortcut). |
| `APP_DIR` | `../app` | App directory shipped to the instance (`stub` for the stub app). |
| `BPA_EXCLUSION` | `false` | `true` only in a Region where VPC Block Public Access blocks the instance's internet access. |

Stack outputs (also in `infra/cdk-outputs.json`): `Url`, `AlbDns`, `InstanceId`, `KmsKeyArn`, `SnapshotBucket`, `PcrParameter`, `RelayerSecretArn`.

Fund the relayer address with a little test BNB: it pays gas for `settleBatch` and the faucet. `infra/verify/stack-wallets.mjs` (after `npm ci` in `app/scripts`) prints the stack wallets' addresses and balances and can fund them from the deployer (`--fund relayer=0.03,mm=0.02`, keeping at least 0.03 test BNB on the deployer); keys stay in memory and are never printed.

## 4. Register the enclave and run the remote e2e

The first deploy (and any deploy after the master secret was destroyed) produces a signer that the Registry does not know yet:

```bash
cd app
NETWORK=opbnb HOST_URL=https://<domain> EXPECT_PCR0=<PCR0 of your own build> ./scripts/e2e-remote.sh
```

`e2e-remote.sh` waits for `"keys":"ready"`, calls `Vault.resetEpoch()` if the host waits for it, verifies the real attestation against the pinned AWS Nitro root and `EXPECT_PCR0`, registers the signer if it is new, then runs the scripted user (faucet, deposit, bands, RFQ, order, cancel, fill, Merkle proof, close, withdraw). Exit 0 means pass. `register-enclave.js` refuses a real enclave without `EXPECT_PCR0`.

Only a fresh deploy (or a destroyed master secret) gives a new signer. If the signer changes on an existing deployment, find out why before you register it: a host that points `kms_init` at a KMS key it controls also produces a new signer whose key it knows ([SR-16](SECURITY-REVIEW.md)).

## 5. Verify the attestation yourself

```bash
cd app/scripts && npm ci
node verify-attestation.js --host https://<domain> --pcr0 <PCR0>
```

It checks the COSE_Sign1 ES384 signature, the certificate chain to the pinned AWS Nitro root CA (`app/scripts/aws-nitro-root-g1.pem`, SHA-256 fingerprint checked), PCR0, the nonce echo, and that the signer and encryption keys in the document match what the host reports. Then confirm the signer on chain: `EnclaveRegistry.isEnclave(signer)`, or `node scripts/list-enclaves.js` with the env file loaded.

To reproduce PCR0 independently, build the image as in [step 3](#3-deploy-the-stack) and compare.

## Operating the deployment

| Event | What happens | What to do |
|---|---|---|
| Enclave or host restart | Same signer (master secret from SSM + KMS). State is restored from the snapshot of the last settled batch. | Nothing. Up to about 15 s of events after that batch are lost. |
| App code change | New PCR0. With `EXPECT_PCR0` set to your build of the new code, `deploy.sh` allowlists it and replaces the instance; the signer stays the same because the master secret is the same. | Nothing on chain. Check `/health`. |
| `ALLOWED_CIDR` change only | Not part of the instance hash, so the security group and WAF IP set update in place. | Re-run `deploy.sh` with the new list and all other variables unchanged. |
| `/health` shows `awaitingReset` | No valid snapshot for the on-chain root (for example after a destroy). | `node scripts/reset-epoch.js` (testnet only) or re-run `e2e-remote.sh`. Deposits are replayed; trading PnL is not reconciled. |
| `/api/config` answers 503 | The enclave has no keys: its PCR0 is not allowlisted or KMS is unreachable. | Re-run `deploy.sh`; read `/var/log/darkpool-bootstrap.log` and the `darkpool-enclave` unit journal through SSM Session Manager. |
| An old signer is no longer used | Still accepted by the Vault until revoked. | `node scripts/revoke-enclave.js 0x<signer>`, check with `list-enclaves.js`. |

On the instance: units `darkpool-enclave`, `darkpool-vsock-bridge`, `darkpool-kms-proxy`, `darkpool-host`, `darkpool-mm`; bootstrap log `/var/log/darkpool-bootstrap.log`; PCRs in `/opt/darkpool/pcr.json`. There is no SSH; use SSM Session Manager.

Finding your egress CIDR: open [checkip.amazonaws.com](https://checkip.amazonaws.com). Some networks use a different egress per destination Region. If the ALB times out, read `sourceIPAddress` of one of your own API calls to the stack's Region in CloudTrail and add that range.

Cost while running, measured in `ap-northeast-1` in December 2026: about $7/day (m6i.xlarge about $6, ALB about $0.6, WAF web ACL with one rule about $0.2), plus small S3, KMS and SSM charges. Each settled batch costs a fraction of a cent of test BNB.

## Destroy

```bash
cd infra
AWS_PROFILE=<profile> REGION=ap-northeast-1 ./destroy.sh   # about 5 minutes
```

This removes the stack, empties and deletes the snapshot bucket, schedules the KMS key for deletion (7 days) and deletes the SSM parameters `/nitro-darkpool/ms-ciphertext` and `/nitro-darkpool/pcr0-allow`. The master secret is gone with them, so the next deploy has a **new signer** and no snapshot: run step 4 again (it calls `resetEpoch` and registers the signer) and revoke the old signer. The contracts on chain are not touched.

## Test the stack alone (stub app)

`infra/stub/` is a minimal enclave, host and market maker that exercise the stack without contracts: the enclave returns a real attestation from `/dev/nsm`.

```bash
cd infra
APP_DIR=stub ALLOWED_CIDR=<cidr> TRUST_INSTANCE_PCR0=1 ./deploy.sh   # shortcut: destroy this stack before you deploy the real app
verify/check.sh    # fetches /api/attestation through the ALB and verifies it against the build PCR0 in SSM
```

## Update the pinned Node.js

The instance runs the official Node.js 26.15.0 binary, pinned by version and SHA-256 in `infra/lib/bootstrap.sh`, because the Amazon Linux 2023 `nodejs26` package lagged behind that security release. To move to a new release, take the `linux-x64.tar.xz` hash from its `SHASUMS256.txt` after checking the file's signature with the [Node.js release keys](https://github.com/nodejs/release-keys):

```bash
curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt
curl -fsSLO https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt.sig
curl -fsSL -o pubring.kbx https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx
gpgv --keyring ./pubring.kbx SHASUMS256.txt.sig SHASUMS256.txt
grep linux-x64.tar.xz SHASUMS256.txt
```

Then update `NODE_VERSION` and `NODE_SHA256` in `infra/lib/bootstrap.sh`, `.nvmrc` and the `engines` fields in the `package.json` files.
