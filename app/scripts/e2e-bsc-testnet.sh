#!/bin/bash
# BSC testnet e2e (bonus): needs .run/addresses-bsc.env from scripts/deploy-bsc-testnet.js. Enclave runs with --dev locally, chain is real (chain 97).
# NOTE: retired. register-enclave.js now refuses mock (--dev) enclaves on chain 97 (a mock signer on the live Registry
# can sign batches). Use scripts/e2e-remote.sh against a real Nitro enclave instead.
# Run once per deployment; a second run needs Vault.resetEpoch() first (the new enclave has a new key and empty state).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:$PATH"
RUN=$PWD/.run; mkdir -p $RUN; : > $RUN/pids
cleanup() { set +e; [ -s $RUN/pids ] && kill $(cat $RUN/pids) 2>/dev/null; }
trap cleanup EXIT
wait_http() { for i in $(seq 1 60); do curl -fs "$1" >/dev/null 2>&1 && return 0; sleep 1; done; echo "timeout $1"; exit 1; }
(cd scripts && npm ci --silent)
set -a; . $RUN/addresses-bsc.env; set +a
node scripts/bsc-prepare.js
(cd enclave && CGO_ENABLED=0 go build -o darkpool-enclave .)
./enclave/darkpool-enclave --dev > $RUN/enclave-bsc.log 2>&1 & echo $! >> $RUN/pids
sleep 1
export PORT=8081 ENCLAVE_ADDR=127.0.0.1:5005 INDEX_MODE=fixed INDEX_FIXED=60000 RELAYER_KEY=$(node scripts/bsc-prepare.js --get deployer)
(cd host && exec node server.js > $RUN/host-bsc.log 2>&1) & echo $! >> $RUN/pids
wait_http http://127.0.0.1:8081/health
until curl -fs http://127.0.0.1:8081/api/config | grep -q signer; do sleep 1; done
HOST_URL=http://127.0.0.1:8081 OWNER_KEY=$(node scripts/bsc-prepare.js --get deployer) ALLOW_MOCK=1 node scripts/register-enclave.js
MMK=$(node scripts/bsc-prepare.js --get mm)
(cd mm && HOST_URL=http://127.0.0.1:8081 MM_KEY=$MMK MM_DEPOSIT_USDT=200000 exec node mm.js > $RUN/mm-bsc.log 2>&1) & echo $! >> $RUN/pids
sleep 30
HOST_URL=http://127.0.0.1:8081 USER_KEY=$(node scripts/bsc-prepare.js --get user) node scripts/e2e-user.js
echo "BSC TESTNET E2E PASSED"
