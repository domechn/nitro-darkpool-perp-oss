#!/bin/bash
# Remote e2e against a deployed stack (real Nitro enclave behind the WAF-protected ALB), BSC testnet (97) by default, NETWORK=opbnb for opBNB testnet (5611).
# usage: HOST_URL=https://<domain or alb> EXPECT_PCR0=<build PCR0 hex from SSM> ./scripts/e2e-remote.sh
# Owner steps it runs: resetEpoch if the host waits for it, verify the REAL attestation (no --allow-mock), register the signer + PCR0.
# Then the scripted user (deposit, bands, RFQ, order/cancel, fill, batch + Merkle proof, close, withdraw).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${HOST_URL:?}" "${EXPECT_PCR0:?}"
export EXPECT_PCR0 # register-enclave.js refuses a real enclave without it
set -a; . ".run/addresses-${NETWORK:-bsc}.env"; set +a
(cd scripts && npm ci --silent)
OWNER_KEY=$(node scripts/bsc-prepare.js --get deployer)
export OWNER_KEY
echo "=== host health ==="
for i in $(seq 1 120); do curl -fsS "$HOST_URL/health" | grep -q '"keys":"ready"' && break; [ "$i" = 120 ] && { echo "enclave keys never became ready"; curl -fsS "$HOST_URL/health"; exit 1; }; sleep 5; done
curl -fsS "$HOST_URL/health"; echo
for i in $(seq 1 10); do
  if curl -fsS "$HOST_URL/health" | grep -q '"awaitingReset":true'; then
    echo "=== Vault.resetEpoch (host is waiting for it) ==="
    node scripts/reset-epoch.js
    break
  fi
  sleep 3
done
until curl -fsS "$HOST_URL/api/config" | grep -q signer; do sleep 2; done
echo "=== verify attestation (real, pinned AWS root, PCR0 from the build) ==="
node scripts/verify-attestation.js --host "$HOST_URL" --pcr0 "$EXPECT_PCR0"
echo "=== register enclave signer ==="
HOST_URL="$HOST_URL" node scripts/register-enclave.js
echo "=== scripted user ==="
HOST_URL="$HOST_URL" USER_KEY=$(node scripts/bsc-prepare.js --get user) node scripts/e2e-user.js
echo "REMOTE E2E PASSED"
