#!/bin/bash
# deploy.sh <rpc-url-as-seen-from-docker> <chain-id> <private-key-file-or-hex-in-env DEPLOY_KEY> [docker-network]
# Writes .run/addresses.env (USDT_ADDRESS, REGISTRY_ADDRESS, VAULT_ADDRESS). Never prints the key.
set -euo pipefail
cd "$(dirname "$0")/.."
RPC="$1"; CHAIN="$2"; NET="${3:-}"
: "${DEPLOY_KEY:?DEPLOY_KEY env (hex private key) required}"
OWNER=$(cd scripts && node -e 'import("ethers").then(({Wallet})=>console.log(new Wallet(process.env.DEPLOY_KEY).address))')
mkdir -p .run; rm -rf contracts/broadcast
NETARG=(); [ -n "$NET" ] && NETARG=(--network "$NET") || NETARG=(--network host)
docker run --rm "${NETARG[@]}" -e OWNER="$OWNER" -e DEPLOY_KEY -v "$PWD:/w" -w /w/contracts --entrypoint sh ghcr.io/foundry-rs/foundry:latest \
  -c "forge script script/Deploy.s.sol --rpc-url '$RPC' --private-key \$DEPLOY_KEY --broadcast --chain-id $CHAIN >/w/.run/deploy.log 2>&1" || { tail -20 .run/deploy.log; exit 1; }
node -e '
const j=JSON.parse(require("fs").readFileSync("contracts/broadcast/Deploy.s.sol/'"$CHAIN"'/run-latest.json"));
const a={};for(const t of j.transactions) if(t.transactionType==="CREATE") a[t.contractName]=t.contractAddress;
const s=`USDT_ADDRESS=${a.MockUSDT}\nREGISTRY_ADDRESS=${a.EnclaveRegistry}\nVAULT_ADDRESS=${a.Vault}\nSTART_BLOCK=${parseInt(j.receipts[0].blockNumber,16)}\nOWNER=${j.transactions[0].transaction.from}\n`;
require("fs").writeFileSync(".run/addresses.env",s);console.log(s)'
