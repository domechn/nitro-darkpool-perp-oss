# Contributing

Bug reports, fixes and documentation improvements are welcome. Please read this page before you open an issue or a pull request.

## Reporting bugs and requesting features

Use the GitHub issue tracker. Check open and recently closed issues first. Include:

- the commit you ran,
- the exact commands, the chain (local anvil, opBNB testnet) and the AWS Region if you deployed,
- what you expected and what happened, with the relevant output (`/health`, the e2e script output, the bootstrap log),
- anything unusual about your environment.

Security issues: do not open a public issue; see [SECURITY.md](SECURITY.md).

## Pull requests

1. Work against the latest `main`.
2. Open an issue first for anything larger than a small fix.
3. Keep the change focused; do not reformat unrelated code.
4. Run the checks below and say in the pull request which ones you ran.
5. Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, ...).

## Development setup

Docker (for the Foundry image), Go 1.24+, Node.js 26.15.0 (`.nvmrc`). AWS is needed only to deploy; everything below runs locally.

## Before you push

```bash
cd app
./scripts/test-all.sh                 # forge, go (enclave), JS vectors, attestation verifier, liquidation price
(cd host && npm ci && npm test)       # K-line aggregation
./scripts/e2e-local.sh                # full local flow on anvil with the --dev enclave; exit 0 = pass
(cd ../infra && npm ci && npm run build && npx cdk synth -c appDir=stub -c allowedCidr=127.0.0.1/32 >/dev/null)   # stack type-checks and synthesizes
bash ../infra/test/deploy-gate.test.sh  # deploy.sh allowlists a new PCR0 only with EXPECT_PCR0 or TRUST_INSTANCE_PCR0=1
```

A change to the enclave, the client library or the contracts that you have only tested locally should say so in the pull request: the real Nitro path (attestation from `/dev/nsm`, KMS with a Recipient) runs only on an EC2 instance with Nitro Enclaves.

## Rules the code relies on

| Rule | Where it is checked |
|---|---|
| Go, JS and Solidity agree on ECIES, EIP-712, key derivation and the batch digest | Shared vectors in `app/docs/vectors/` and [app/CONTRACT.md](app/CONTRACT.md), read by `go test`, `client/test/vectors.test.js` and `forge test` |
| `app/client/darkpool.js` is the only source of the client library | `app/scripts/sync-client.sh` copies it to `host/lib/`, `mm/lib/` and builds `frontend/vendor/darkpool.bundle.js`; commit all of them together |
| The enclave image builds reproducibly | Pinned base image digest, `FROM scratch`, mtimes 0 in `app/enclave/Dockerfile`; a change that adds build-time randomness changes PCR0 on every build |
| No mock enclave outside local anvil | `EnclaveRegistry` rejects all-zero and mock-pattern PCR0; `register-enclave.js` refuses mock enclaves on any chain but 31337 |
| Nothing is opened to `0.0.0.0/0` | `infra/lib/stack.ts` accepts only /16 to /32 CIDRs |
| No secrets in the repository, argv or logs | Keys live in `~/.nitro-darkpool/`, `app/.run/` (gitignored) or Secrets Manager; scripts print addresses, never keys |
| No third-party CDN in the page | Frontend dependencies are vendored in `app/frontend/vendor/` |

A change to [app/CONTRACT.md](app/CONTRACT.md) is a breaking change for the enclave, the client, the contracts and the infra stack: update the vectors and all implementations in the same pull request.

## Documentation

- Current guides: [README.md](README.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DEPLOY.md](docs/DEPLOY.md), [docs/DECISIONS.md](docs/DECISIONS.md), [app/CONTRACT.md](app/CONTRACT.md).
- Run records (`app/docs/DEMO.md`, `app/docs/E2E-LOCAL.md`, `infra/docs/STUB-DEPLOY.md`) are dated evidence; do not update them for new behavior, write the new behavior into the guides.
- Add a [CHANGELOG.md](CHANGELOG.md) entry for user-visible changes, with how it was verified.
- Write English. Never put account IDs, ARNs, private IP ranges, host names of private deployments or keys in documentation; use placeholders such as `<profile>` and `<cidr>`.
