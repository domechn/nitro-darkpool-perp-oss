#!/usr/bin/env bash
# Off-instance attestation check against the deployed stack: URL from cdk-outputs.json, build PCR0 from SSM.
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION="${REGION:-ap-northeast-1}"
URL=$(node -e "console.log(require('../cdk-outputs.json').NitroDarkpool.Url)")
PARAM=$(node -e "console.log(require('../cdk-outputs.json').NitroDarkpool.PcrParameter)")
PCR0=$(aws ssm get-parameter --name "$PARAM" --query Parameter.Value --output text --region "$AWS_REGION" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).PCR0))")
echo "url=$URL build_pcr0=$PCR0"
[ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null
node verify.mjs "$URL" "$PCR0"
