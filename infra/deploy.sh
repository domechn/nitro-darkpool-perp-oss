#!/usr/bin/env bash
# One-command deploy (default region ap-northeast-1).
# Env: AWS_PROFILE (optional; default AWS credential chain), REGION (default ap-northeast-1), APP_DIR (default ../app),
# ALLOWED_CIDR (default: /24 around your public IP), BPA_EXCLUSION=true (only where VPC Block Public Access is on),
# CERTIFICATE_ARN (ACM cert in REGION; enables HTTPS on 443 and 80->443 redirect), DOMAIN_NAME (host name the cert covers, for the Url output),
# REPLACE_INSTANCE=<token> (force a new instance with unchanged code), PCR0_KEEP (allowlisted PCR0 values kept, default 2),
# RPC_URL CHAIN_ID VAULT_ADDRESS REGISTRY_ADDRESS USDT_ADDRESS RELAYER_SECRET_ARN INSURANCE_ADDRESS (optional; the deployer, whose deposit is the insurance fund)
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION="${REGION:-ap-northeast-1}"; export AWS_DEFAULT_REGION="$AWS_REGION" CDK_DEFAULT_REGION="$AWS_REGION"
APP_DIR="${APP_DIR:-../app}"
ALLOW_PARAM=/nitro-darkpool/pcr0-allow
if [ -z "${ALLOWED_CIDR:-}" ]; then
  ip="$(curl -fsS https://checkip.amazonaws.com | tr -d '[:space:]')"
  ALLOWED_CIDR="${ip%.*}.0/24"
fi
echo "appDir=$APP_DIR allowedCidr=$ALLOWED_CIDR profile=${AWS_PROFILE:-default} region=$AWS_REGION"
START=$(date +%s)
npm ci --no-audit --no-fund
deploy() {
  npx cdk deploy NitroDarkpool --require-approval never --outputs-file cdk-outputs.json \
    -c appDir="$APP_DIR" -c allowedCidr="$ALLOWED_CIDR" -c bpaExclusion="${BPA_EXCLUSION:-false}" \
    -c RPC_URL="${RPC_URL:-https://opbnb-testnet-rpc.bnbchain.org}" -c CHAIN_ID="${CHAIN_ID:-5611}" \
    -c VAULT_ADDRESS="${VAULT_ADDRESS:-}" -c REGISTRY_ADDRESS="${REGISTRY_ADDRESS:-}" -c USDT_ADDRESS="${USDT_ADDRESS:-}" \
    -c START_BLOCK="${START_BLOCK:-}" -c INSURANCE_ADDRESS="${INSURANCE_ADDRESS:-}" -c INDEX_MODE="${INDEX_MODE:-binance}" \
    -c relayerSecretArn="${RELAYER_SECRET_ARN:-}" -c certificateArn="${CERTIFICATE_ARN:-}" -c domainName="${DOMAIN_NAME:-}" \
    -c replaceNonce="${REPLACE_INSTANCE:-}" -c pcr0Allow="$1"
}
allow="$(aws ssm get-parameter --name "$ALLOW_PARAM" --query Parameter.Value --output text 2>/dev/null || true)"
deploy "$allow"
# The instance builds the EIF and publishes its PCR0. A PCR0 not yet in the KMS key policy is appended (newest
# PCR0_KEEP kept) and the policy is redeployed; the enclave keeps retrying kms_init until it is allowed.
pcr0="$(aws ssm get-parameter --name /nitro-darkpool/pcr --query Parameter.Value --output text | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).PCR0.toLowerCase()))')"
case ",$allow," in
  *",$pcr0,"*) echo "PCR0 $pcr0 already allowlisted" ;;
  *)
    allow="$(printf '%s\n' ${allow//,/ } "$pcr0" | grep . | tail -n "${PCR0_KEEP:-2}" | paste -sd, -)"
    echo "allowlisting PCR0 $pcr0 -> $allow"
    aws ssm put-parameter --name "$ALLOW_PARAM" --type String --overwrite --value "$allow" >/dev/null
    deploy "$allow"
    ;;
esac
echo "deploy took $(( $(date +%s) - START ))s"
cat cdk-outputs.json
