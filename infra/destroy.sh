#!/usr/bin/env bash
# Tear down the NitroDarkpool stack. Env: AWS_PROFILE (optional; default AWS credential chain), REGION (default ap-northeast-1).
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION="${REGION:-ap-northeast-1}"; export AWS_DEFAULT_REGION="$AWS_REGION" CDK_DEFAULT_REGION="$AWS_REGION"
# destroy still synthesizes the app, so give it valid dummy context (own output dir: no clash with a running deploy)
npx cdk destroy NitroDarkpool --force -o cdk.out.destroy -c appDir="${APP_DIR:-stub}" -c allowedCidr=127.0.0.1/32
# The KMS key is scheduled for deletion (7 days) by the stack; these parameters live outside it.
for n in /nitro-darkpool/ms-ciphertext /nitro-darkpool/pcr0-allow; do aws ssm delete-parameter --name "$n" 2>/dev/null || true; done
