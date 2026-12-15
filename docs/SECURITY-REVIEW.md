# Security review (2026-12-15)

Scope: everything in this repository except vendored code (`app/enclave/vendor`, `app/frontend/vendor`). Threat model: the one in [ARCHITECTURE.md](ARCHITECTURE.md). The parent instance and the host process are untrusted, and the enclave, the contracts and the operator's own machine are trusted.

Severity is rated against that threat model, so "the host can do X" counts even where the demo accepts it as a trust shortcut.

## Tools

| Tool | Target | Result |
|---|---|---|
| Semgrep 1.182.0 (`p/default`, `p/javascript`, `p/golang`, `p/secrets`, `p/smart-contracts`, `p/dockerfile`) | all first-party code | 41 findings: Solidity gas-style notes, `scratch` image without `USER`, RSA-2048, CDK `path.join` of a local CLI argument, Playwright test URLs. All triaged as not exploitable. |
| gitleaks 8.21 | full git history | 1 hit: the test vector `enc_pubkey` in `app/CONTRACT.md`, a public key. False positive. |
| `npm audit` | all 8 lockfiles | 0 findings, except low `minimatch` advisory through `aws-cdk-lib` in `infra` (fixed). |
| govulncheck 1.11.0 | `app/enclave` | No reachable third-party advisory. `golang.org/x/crypto` v0.31.0 and `golang.org/x/sys` v0.28.0 have advisories in packages the enclave does not call (`ssh`, `openpgp`, `windows`). Standard library advisories depend on the Go version of the pinned build image (see SR-17). |
| Checkov 3.3.30 | synthesized CloudFormation template | 15 failed checks before, 13 after. The rest are accepted (see SR-18). |
| Manual review | enclave, host, frontend, contracts, CDK, deploy and owner scripts | Findings below. |

## Fixed in this change

| ID | Severity | Finding | Fix |
|---|---|---|---|
| SR-01 | High | `infra/deploy.sh` added the PCR0 the instance wrote to SSM to the KMS key policy without comparing it to anything. The instance role can write that parameter, so a compromised instance could have an image of its choice receive the master secret on the next deploy. | A new PCR0 is allowlisted only if it equals `EXPECT_PCR0`, the PCR0 of your own build. Setting `TRUST_INSTANCE_PCR0=1` accepts the instance's value instead, as an explicit shortcut. |
| SR-02 | High | `register-enclave.js` registered any genuine AWS attestation when `EXPECT_PCR0` was unset. A genuine attestation proves which image runs, not that it is this project's image, and a registered signer can sign withdrawals. | A real (non-mock) enclave now needs `EXPECT_PCR0`. `e2e-remote.sh` exports it. |
| SR-03 | Medium | The host HTTP server listened on all interfaces by default, so a local run exposed the faucet (which spends the relayer's gas) to the LAN. | It binds `HOST`, default `127.0.0.1`. The EC2 unit sets `HOST=0.0.0.0`; there the security group admits only the ALB. |
| SR-04 | Medium | The page that holds the session key and asks the wallet to sign sent no CSP and no framing protection (clickjacking). | `Content-Security-Policy` (`script-src 'self'`, `frame-ancestors 'none'`, and so on), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. |
| SR-05 | Low | `/api/config` returned `RPC_URL` to every browser, and errors in `/health` and in API responses could repeat it. Provider URLs often carry an API key. | `rpcUrl` is returned only when it has no path, query or credentials (otherwise `null`). The URL is redacted from errors. |
| SR-06 | Low | Host-supplied strings (batch fields, band labels, attestation fields) went into `innerHTML` unescaped. In this deployment the host also serves the JavaScript, so this gave it nothing new, but it is unsafe if the frontend is ever served from elsewhere. | Escaped. |
| SR-07 | Low | The static file check `startsWith(FRONTEND)` also matched a sibling directory such as `frontend-x`. | Compares against `FRONTEND + path.sep`. |
| SR-08 | Low | The IMDS hop limit of 2 let containers on the instance reach the role credentials. | Hop limit 1. Nothing on the instance needs IMDS from a container. |
| SR-09 | Low | The ALB forwarded HTTP headers with invalid field names. | `routing.http.drop_invalid_header_fields.enabled=true`. |
| SR-10 | Low | Automatic rotation was off on the master secret key. | Enabled. KMS keeps old key material, so the stored ciphertext still decrypts. |
| SR-11 | Low | `e2e-local.sh` published anvil on all interfaces. Its dev accounts are unlocked. | Published on `127.0.0.1` only. |
| SR-12 | Low | `minimatch` advisory through `aws-cdk-lib` 2.278.0. | `aws-cdk-lib` 2.279.0. |
| SR-13 | Info | `verify-attestation.js` compared PCR0 case-sensitively, so an upper-case `EXPECT_PCR0` failed. | Lower-cased. |

None of these change the enclave image (PCR0) or the contracts.

## Open: need an enclave image or contract change

Each of these changes PCR0, the contracts, or both. Fixing them means deploying new contracts and registering the new signer.

| ID | Severity | Finding | Recommended fix |
|---|---|---|---|
| SR-14 | Critical | Deposits forwarded by the host are not bound on chain. The Vault checks only `depositsProcessed <= depositCount`, not who deposited what. A malicious host can forward a fake deposit to an address it controls, withdraw it in a batch the enclave signs correctly, and take other users' USDT. | The Vault keeps a running hash of deposits (`depositHashAt[i]`). The enclave includes the hash of the deposits it processed in the signed batch digest, and `settleBatch` requires it to equal `depositHashAt[depositsProcessed]`. |
| SR-15 | High | The host feeds the index price. A malicious host can move the price to liquidate positions or to raise a trader's available margin for a withdrawal. | The enclave verifies signed oracle prices (signature, staleness bound, maximum move per update) instead of trusting the host. |
| SR-16 | High | `kms_init` takes the KMS key id and the AWS credentials from the host. A host can point the enclave at a KMS key it controls, in any account, and then decrypt the stored `CiphertextBlob` itself. That gives the host the master secret and the signer key. The attestation shows the genuine PCR0, so the only sign is that the signer address changes and has to be registered again. | Pin the expected key ARN in the image, or put the key ARN in the attestation and have `register-enclave.js` compare it with the stack output `KmsKeyArn`. Until then, do not register a new signer for an existing deployment without knowing why it changed. |
| SR-17 | Medium | The enclave keeps every mailbox item and every batch in memory, and any wallet can create an account. Over time, or under spam, the enclave runs out of memory, and a large batch blob can push `settleBatch` past the block gas limit. | Trim mailbox and batch history, limit accounts and requests per account, and require a deposit before an account gets a batch entry. |
| SR-18 | Medium | The Go build image is pinned by digest, which keeps it reproducible but also keeps it old. `x/crypto` and `x/sys` are old as well. govulncheck run with Go 1.27.1 shows reachable standard library advisories in `net/http`, `crypto/tls`, `crypto/x509` and `encoding/json`. Whether they apply depends on the pinned image's Go version, which this review did not check. | Move the digest to a current Go release, update the modules, re-vendor, publish the new PCR0. |

## Accepted for the demo

- Account root administers the KMS key policy and can therefore change which images get the secret (stated in [ARCHITECTURE.md](ARCHITECTURE.md#enclave-master-secret-kms)).
- `Vault.resetEpoch()` lets the owner reset the root (testnet only). `MockUSDT` has a public mint.
- The session key sits unencrypted in `localStorage` for 24 h. RFQ has one global rate limit, so one caller can use it up for everyone.
- The instance has a public IP for outbound traffic. No inbound rule reaches it except port 8080 from the ALB security group.
- Without `CERTIFICATE_ARN` the ALB serves plain HTTP.
- No ALB access logs, no S3 access logs, no VPC flow logs, no WAF managed rule groups. Secrets use the AWS managed key.
- Checkov CKV_AWS_46 ("secrets in user data") is a false positive: user data fetches the keys from Secrets Manager at boot and contains no key.

## How the fixes were checked

- Host: run locally against a `--dev` enclave. It listens on `127.0.0.1` only. The response headers are present. `/../`, `%2e%2e`, `..%2f` and sibling-directory paths answer 404. `rpcUrl` is `null` for a URL with a path, and the URL does not appear in the log or in `/health`.
- Frontend: loaded in headless Chrome under the new CSP. The scripts load and the page renders. The only CSP violation is a deliberately injected inline script (positive control), which was blocked.
- CDK: `npm run build` and `cdk synth` pass. Compared with the previous template, the only changes are key rotation, the ALB attribute, the IMDS hop limit and the instance's logical id (new app hash, so a new instance).
- Deploy gate: `infra/test/deploy-gate.test.sh` runs `deploy.sh` against stubbed `aws`, `npm` and `npx`. A new PCR0 with no `EXPECT_PCR0` and with a wrong one is refused; a matching one (`0x` prefix, upper case) and `TRUST_INSTANCE_PCR0=1` are allowlisted; an already allowlisted one changes nothing.
- Unit tests: `go vet` and `go test` (enclave), client vectors, host K-line, attestation verifier and liquidation price tests pass. Forge tests and `e2e-local.sh` were not run here (no Foundry on this machine).
