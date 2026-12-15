# Security

## Reporting a vulnerability

Please report security issues privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do **not** open a public issue or pull request for a security problem.

Include the affected component (enclave, contracts, client library, host, infra stack), the commit, and steps to reproduce.

## Scope notes

- This is testnet demo code with test tokens. It is not audited and has deliberate trust shortcuts, listed in [README.md](README.md#known-limits) and [docs/DECISIONS.md](docs/DECISIONS.md). A report that one of those shortcuts can be abused is still welcome if it shows an impact the documentation does not already state.
- In scope: anything that lets the host, the relayer or a third party read hidden orders or balances, forge or replay an order or a batch, move another trader's funds, or obtain the enclave master secret; and any way the infra stack exposes more than `ALLOWED_CIDR`.
- `--dev` mode (mock attestation, random keys) and the well-known anvil keys used by `app/scripts/e2e-local.sh` are local test fixtures, not vulnerabilities.
- Never reuse any key or address from this repository, its scripts or its test vectors for anything of value.
