#!/bin/bash
# Local end-to-end: anvil (docker foundry) + contracts + enclave --dev + host + market maker + scripted user. Exit 0 on success.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:$PATH"
RUN=$PWD/.run; mkdir -p $RUN; : > $RUN/pids
# well-known anvil dev keys (local only): 0 owner/deployer, 1 relayer, 2 market maker, 3 scripted user
K0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
K1=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
K2=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
K3=0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6
cleanup() { set +e; [ -s $RUN/pids ] && kill $(cat $RUN/pids) 2>/dev/null; docker rm -f dp-anvil >/dev/null 2>&1; }
trap cleanup EXIT
step() { echo; echo "=== $* ==="; }
wait_http() { for i in $(seq 1 60); do curl -fs "$1" >/dev/null 2>&1 && return 0; sleep 1; done; echo "timeout waiting for $1"; tail -20 $RUN/*.log; exit 1; }

step "install deps"
(cd client && npm ci --silent) ; (cd scripts && npm ci --silent); (cd host && npm ci --silent); (cd mm && npm ci --silent)
./scripts/sync-client.sh >/dev/null
git diff --quiet -- host/lib mm/lib frontend/vendor || echo "note: synced client copies differ from the committed ones"

step "build enclave (Go)"
(cd enclave && go test ./... && CGO_ENABLED=0 go build -o darkpool-enclave .)

step "anvil + deploy"
docker rm -f dp-anvil >/dev/null 2>&1 || true
docker network create dp >/dev/null 2>&1 || true
docker run -d --name dp-anvil --network dp -p 127.0.0.1:8545:8545 --entrypoint anvil ghcr.io/foundry-rs/foundry:latest --host 0.0.0.0 >/dev/null
wait_http_rpc() { for i in $(seq 1 30); do curl -fs -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8545 >/dev/null 2>&1 && return 0; sleep 1; done; exit 1; }
wait_http_rpc
DEPLOY_KEY=$K0 ./scripts/deploy.sh http://dp-anvil:8545 31337 dp
set -a; . $RUN/addresses.env; set +a

step "enclave (--dev) + host"
DEVMS=$(printf "%064x" 4242)
SNAP=$RUN/snapshots; rm -rf $SNAP
start_enclave() { ./enclave/darkpool-enclave --dev --dev-ms $DEVMS >> $RUN/enclave.log 2>&1 & echo $! > $RUN/enclave.pid; echo $! >> $RUN/pids; }
start_host() { (cd host && SNAPSHOT_DIR=$SNAP exec node server.js >> $RUN/host.log 2>&1) & echo $! > $RUN/host.pid; echo $! >> $RUN/pids; }
: > $RUN/enclave.log; : > $RUN/host.log
start_enclave
# 2>&1 & echo $! >> $RUN/pids
sleep 1
export RPC_URL=http://127.0.0.1:8545 CHAIN_ID=31337 ENCLAVE_ADDR=127.0.0.1:5005 PORT=8080 RELAYER_KEY=$K1 INDEX_MODE=${INDEX_MODE:-fixed} INDEX_FIXED=60000 INDEX_FILE=$RUN/index.txt INSURANCE_ADDRESS=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
echo 60000 > $RUN/index.txt # fixed index price; e2e-liq.js moves it
start_host
wait_http http://127.0.0.1:8080/health
until curl -fs http://127.0.0.1:8080/api/config | grep -q signer; do sleep 1; done
curl -fs http://127.0.0.1:8080/api/config; echo

step "register enclave signer (verify attestation first)"
HOST_URL=http://127.0.0.1:8080 OWNER_KEY=$K0 ALLOW_MOCK=1 node scripts/register-enclave.js

step "liquidation (no market maker yet: empty book, insurance fund = owner deposit)"
K5=0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba; K6=0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e
K7=0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356; K8=0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97
HOST_URL=http://127.0.0.1:8080 RPC_URL=http://127.0.0.1:8545 INDEX_FILE=$RUN/index.txt OWNER_KEY=$K0 LONG_KEY=$K5 SHORT_KEY=$K6 MAKER_KEY=$K7 GAP_KEY=$K8 node scripts/e2e-liq.js

step "market maker"
(cd mm && HOST_URL=http://127.0.0.1:8080 MM_KEY=$K2 exec node mm.js > $RUN/mm.log 2>&1) & echo $! >> $RUN/pids
for i in $(seq 1 60); do grep -q "filled\|account" $RUN/mm.log 2>/dev/null && curl -fs http://127.0.0.1:8080/api/bands | grep -q '"bid"' && break; sleep 1; done
sleep 8
tail -3 $RUN/mm.log

step "scripted user"
HOST_URL=http://127.0.0.1:8080 USER_KEY=$K3 node scripts/e2e-user.js

step "state persistence: restart enclave, then host, then both"
K4=0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a
persist() { PHASE=$1 HOST_URL=http://127.0.0.1:8080 RPC_URL=http://127.0.0.1:8545 USER_KEY=$K4 STATE_FILE=$RUN/persist.json node scripts/e2e-persist.js; }
persist before
for what in enclave host both; do
  echo "--- restart $what"
  [ "$what" != host ] && kill $(cat $RUN/enclave.pid)
  [ "$what" != enclave ] && kill $(cat $RUN/host.pid)
  sleep 1
  [ "$what" != host ] && start_enclave
  [ "$what" != enclave ] && start_host
  wait_http http://127.0.0.1:8080/health
  until curl -fs http://127.0.0.1:8080/api/config | grep -q signer; do sleep 1; done
  sleep 4
  persist after
  [ "$what" != both ] && persist before
done
grep -q "enclave restored from snapshot" $RUN/host.log || { echo "host log shows no snapshot restore"; exit 1; }

step "tests"
echo "(forge/go/js vector tests are run by scripts/test-all.sh)"
echo; echo "E2E LOCAL PASSED"
