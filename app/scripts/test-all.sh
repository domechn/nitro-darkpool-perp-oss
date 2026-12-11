#!/bin/bash
# forge (docker foundry), go, JS vectors, attestation verifier tests
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:$PATH"
echo "--- forge"; docker run --rm -v "$PWD:/w" -w /w/contracts --entrypoint forge ghcr.io/foundry-rs/foundry:latest test 2>&1 | grep -E "^\[|Suite result"
echo "--- go (enclave)"; (cd enclave && go test -v ./... 2>&1 | grep -E "^(---|ok|FAIL)")
echo "--- js vectors"; (cd client && npm ci --silent && node test/vectors.test.js)
echo "--- verify-attestation"; (cd scripts && npm ci --silent && node test/verify-attestation.test.js)
echo "--- liq-price"; node scripts/test/liq-price.test.cjs
