# Stub deploy: one-command Nitro Enclave stack, verified from scratch

> **Run record, 2026-12-09.** The first from-scratch deploy of the stack with the stub app, kept as evidence. Defaults quoted here (BSC testnet RPC, chain 97, PCR0 not reproducible) were changed later: the stack now defaults to opBNB testnet and the enclave image builds reproducibly. Current instructions: [docs/DEPLOY.md](../../docs/DEPLOY.md#test-the-stack-alone-stub-app).

Account **<TARGET_ACCOUNT_ID>**, region **ap-northeast-1 (Tokyo)**, stack `NitroDarkpool`.
Final run: destroyed, then deployed from an empty `cdk.out`/`node_modules` at 2026-12-09T17:47:16Z; attestation checked off-instance at 17:53:48Z. The stack is left **running** (m6i.xlarge + ALB + WAF).

## Commands

```bash
# credentials: any AWS profile that can deploy the stack (AWS_PROFILE=<profile>)
cd infra
./destroy.sh                      # tear down (defaults: <profile>, ap-northeast-1)
APP_DIR=stub ALLOWED_CIDR=<CIDR_1>,<CIDR_2> \
  ./deploy.sh                     # one command: npm ci + cdk deploy
verify/check.sh                   # off-instance attestation check
```

`deploy.sh` env: `AWS_PROFILE` (default `<profile>`), `REGION` (default `ap-northeast-1`), `APP_DIR` (default `../app`), `ALLOWED_CIDR` (comma list; default the /24 around your checkip address), `BPA_EXCLUSION=true` (only in a region with VPC Block Public Access on; default off), `RPC_URL` (default `https://bsc-testnet.publicnode.com`), `CHAIN_ID` (97), `VAULT_ADDRESS`, `REGISTRY_ADDRESS`, `USDT_ADDRESS`, `RELAYER_SECRET_ARN` (import an existing key instead of generating one).

## Stack outputs (final run)

| Output | Value |
|---|---|
| Url (ALB, WAF-protected) | http://<ALB_DNS> |
| InstanceId | `i-<INSTANCE_ID>` |
| PcrParameter (SSM) | `/nitro-darkpool/pcr` |
| RelayerSecretArn | Secrets Manager secret `Relayer101681FA-*` in the stack (value never printed) |

Deploy time: **CloudFormation 296.85 s, deploy.sh end to end 328 s** (earlier from-scratch runs: 294 s / 319 s and 293 s / 312 s). Destroy takes about 5 min.

Network path: internet -> ALB :80 (SG: 80 from `allowedCidr` only) + WAFv2 REGIONAL (default Block, one Allow rule = IP set `allowedCidr`) -> instance :8080 (SG: from ALB SG only). Nothing is open to 0.0.0.0/0 inbound. Own VPC, 2 public subnets, no NAT, no SSH, no key pair, IMDSv2 required, SSM managed instance.

## Attestation check output (final run)

`verify/check.sh` reads the URL from `cdk-outputs.json` and the build PCR0 from SSM, fetches `/api/attestation?nonce=<random>` through the ALB, then verifies on the Mac: COSE_Sign1 ES384 signature, certificate chain to the pinned AWS Nitro root G1 (sha256 fingerprint), validity dates, nonce echo, PCR0 not all zeros and equal to the PCR0 recorded by `nitro-cli build-enclave`.

```
url=http://<ALB_DNS> build_pcr0=2312b7898017d56a28af3b15d36e5648dc87d6558b211fde89d1532418bb0d0a43b1b28525e45d7224d1ba2bea519f2a
{
  "ok": true,
  "module_id": "i-<INSTANCE_ID>-enc<ENCLAVE_ID>",
  "digest": "SHA384",
  "timestamp": "2026-12-09T17:53:48.118Z",
  "cose_signature": "valid (ES384)",
  "chain": "leaf -> ... -> AWS Nitro root G1 (sha256 641A0321A3E244EFE456463195D606317ED7CDCC3C1756E09893F3C68F79BB5B)",
  "nonce": "cb3dcc20f10c353b4fad888a549f07e7",
  "pcr0": "2312b7898017d56a28af3b15d36e5648dc87d6558b211fde89d1532418bb0d0a43b1b28525e45d7224d1ba2bea519f2a",
  "pcr0_matches_expected": true,
  "public_key_hex": "0484dcc220f6cdf4d7651d0a739ac7fae52a5febc3f2609e6ce83283029c7c872bf44b991bd020448cbc8bec1ba632cdceb5456a8279a4cd27b83a920ffb9dd206",
  "user_data_hex": "cd4780f09745d0fe415867fea5ee1ef44f50cbfc54ab1245034913b02f055613",
  "signer_address": "0x0692f2762e4255642edb35577842b5ed18443d76",
  "host_reported_pcr0": "2312b7898017d56a28af3b15d36e5648dc87d6558b211fde89d1532418bb0d0a43b1b28525e45d7224d1ba2bea519f2a",
  "mock": false
}
```

On the instance (via SSM): `darkpool-enclave`, `darkpool-vsock-bridge`, `darkpool-host`, `darkpool-mm` all `active`; `nitro-cli describe-enclaves` shows `State RUNNING, Flags NONE` (not debug mode), `MemoryMiB 1536`; the stub mm logged `RELAYER_KEY absent=true`; `/etc/darkpool/host.env` and `mm.env` are mode 600.

## Pointing appDir at the real app (round 2)

```bash
APP_DIR=../app ALLOWED_CIDR=<CIDR_1>,<CIDR_2> \
  VAULT_ADDRESS=0x... REGISTRY_ADDRESS=0x... USDT_ADDRESS=0x... \
  ./deploy.sh
```

- The app dir must have `enclave/Dockerfile` and `host/package.json` (synth fails early otherwise); `mm/` is optional and gets the `darkpool-mm` unit. It is shipped as an S3 asset without `node_modules`, `target`, `.git`, `*.key`, `*.pem`, `.env`, `cdk.out`, `out`, `cache`, `broadcast`.
- The real `host/server.js` exits when `VAULT_ADDRESS`, `REGISTRY_ADDRESS`, `USDT_ADDRESS` or `RELAYER_KEY` is empty, so `/health` never answers and the deploy fails by design (cfn-signal). Deploy the contracts first and pass the addresses.
- Updating the running stack replaces the instance (new user data), so the enclave gets new keys: re-run `node scripts/register-enclave.js` and `Vault.resetEpoch()` as the app CONTRACT says. The ALB URL stays the same.
- Fund the relayer address: read the key with `aws secretsmanager get-secret-value --secret-id <RelayerSecretArn>` on a trusted machine, or import your own key with `RELAYER_SECRET_ARN`. Same for the MM key (secret `MmKey*`).
- Bootstrap log on the instance: `/var/log/darkpool-bootstrap.log`; PCRs in `/opt/darkpool/pcr.json` and SSM `/nitro-darkpool/pcr`.

## Known gaps

- **Egress CIDR detection.** Egress differs by destination region: checkip.amazonaws.com sees `<CIDR_1>`, connections to Tokyo come from `<CIDR_2>` (found in CloudTrail `sourceIPAddress`). `deploy.sh` only auto-detects the first, so pass both in `ALLOWED_CIDR`. A deploy with only the checkip /24 times out on TCP to the ALB.
- **WAF block not tested from outside.** I had no second network to show a 403 from a non-allowed IP; the SG drops such traffic before WAF anyway. Rule content was read back from the stack.
- **PCR0 is not reproducible across builds.** Each deploy builds the EIF on the instance (apt layer, timestamps), so PCR0 changed every run (492ef4..., 64cb2a..., 2312b7...). The verifier compares against the PCR0 recorded by that build in SSM; the Registry must be updated after every redeploy.
- **Plain HTTP** on the ALB (no domain or certificate for the demo).
- **another account / us-east-1** first attempts: BPA `block-ingress` there blocked the instance's internet, and us-east-1a had no m6i.xlarge capacity. That stack was destroyed (DELETE_COMPLETE, BPA exclusion `delete-complete`); account-level BPA was not changed. Secrets Manager keeps deleted secrets for the 30-day recovery window (each deploy generates new secret names, so no clash).
- `cdk deploy` warns that the assumed-role session cannot assume the `cdk-hnb659fds-deploy-role` and proceeds with the session's own permissions; this works but bypasses the bootstrap roles.
- Cost while running: m6i.xlarge plus ALB plus WAF web ACL, about $7/day in Tokyo (m6i.xlarge ~$6, ALB ~$0.6, WAF ~$0.2; more than the ~$4/day quoted for a single instance, because of the ALB and WAF the owner asked for). Run `./destroy.sh` to stop it.
- Not checked: the real app's enclave/host on this stack (round 2), and reboot survival of the units (they are enabled, but a reboot was not tested).
