#!/bin/bash
# Rendered by lib/stack.ts (placeholders __X__ are replaced by CDK tokens). Runs as root via cloud-init.
set -Eeuo pipefail
mkdir -p /var/log && touch /var/log/darkpool-bootstrap.log
exec > >(tee -a /var/log/darkpool-bootstrap.log) 2>&1
echo "== darkpool bootstrap start $(date -u +%FT%TZ)"

signal() { /opt/aws/bin/cfn-signal -e "$1" --stack "__STACK__" --resource "__LOGICAL_ID__" --region "__REGION__" || true; }
trap 'rc=$?; echo "BOOTSTRAP FAILED rc=$rc line=$LINENO"; signal 1; exit $rc' ERR

export HOME=/root
export AWS_DEFAULT_REGION="__REGION__"

dnf install -y docker aws-nitro-enclaves-cli aws-nitro-enclaves-cli-devel socat git jq unzip xz tar libatomic aws-cfn-bootstrap
# Official Node.js binary pinned by version and SHA-256: the AL2023 nodejs packages lag behind security releases.
# The hash comes from SHASUMS256.txt, whose signature was checked against the Node.js release keys (see README).
NODE_VERSION=26.15.0
NODE_SHA256=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
NODE_TAR="node-v${NODE_VERSION}-linux-x64.tar.xz"
curl -fsSL --retry 3 -o "/tmp/${NODE_TAR}" "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TAR}"
echo "${NODE_SHA256}  /tmp/${NODE_TAR}" | sha256sum -c -
mkdir -p /opt/node && tar -xJf "/tmp/${NODE_TAR}" -C /opt/node --strip-components=1 && rm -f "/tmp/${NODE_TAR}"
ln -sf /opt/node/bin/node /opt/node/bin/npm /opt/node/bin/npx /usr/local/bin/
export PATH=/usr/local/bin:$PATH
node --version

# allocator: 1536 MiB + 2 vCPU for the enclave
sed -i -E 's/^#?memory_mib:.*/memory_mib: 1536/; s/^#?cpu_count:.*/cpu_count: 2/' /etc/nitro_enclaves/allocator.yaml
systemctl enable --now docker
systemctl enable nitro-enclaves-allocator
systemctl restart nitro-enclaves-allocator

# app source (S3 asset)
mkdir -p /opt/darkpool && cd /opt/darkpool
aws s3 cp "__ASSET_URL__" app.zip
rm -rf app && mkdir app && unzip -q app.zip -d app
cd app

# enclave image -> EIF (not debug mode: PCRs must be non-zero)
docker build -t darkpool-enclave:latest enclave/
nitro-cli build-enclave --docker-uri darkpool-enclave:latest --output-file /opt/darkpool/enclave.eif | tee /opt/darkpool/build.json
jq -e '.Measurements.PCR0' /opt/darkpool/build.json >/dev/null
jq -c '.Measurements | {PCR0,PCR1,PCR2}' /opt/darkpool/build.json | tee /opt/darkpool/pcr.json
aws ssm put-parameter --name "__PCR_PARAM__" --type String --overwrite --value "$(cat /opt/darkpool/pcr.json)"

# secrets + env for the host only
mkdir -p /etc/darkpool /var/lib/darkpool/snapshots
umask 077
RELAYER_KEY="$(aws secretsmanager get-secret-value --secret-id "__SECRET_ID__" --query SecretString --output text)"
RELAYER_KEY="${RELAYER_KEY#0x}"
cat > /etc/darkpool/host.env <<EOF
PORT=8080
HOST=0.0.0.0
ENCLAVE_ADDR=127.0.0.1:5005
RPC_URL=__RPC_URL__
CHAIN_ID=__CHAIN_ID__
VAULT_ADDRESS=__VAULT_ADDRESS__
REGISTRY_ADDRESS=__REGISTRY_ADDRESS__
USDT_ADDRESS=__USDT_ADDRESS__
START_BLOCK=__START_BLOCK__
INDEX_MODE=__INDEX_MODE__
KMS_KEY_ID=__KMS_KEY_ID__
MS_PARAM=__MS_PARAM__
SNAPSHOT_BUCKET=__SNAPSHOT_BUCKET__
INSURANCE_ADDRESS=__INSURANCE_ADDRESS__
SNAPSHOT_DIR=/var/lib/darkpool/snapshots
AWS_REGION=__REGION__
RELAYER_KEY=0x$RELAYER_KEY
EOF
unset RELAYER_KEY
# market maker gets its own env (never RELAYER_KEY)
MM_KEY="$(aws secretsmanager get-secret-value --secret-id "__MM_SECRET_ID__" --query SecretString --output text)"
cat > /etc/darkpool/mm.env <<EOF
HOST_URL=http://127.0.0.1:8080
RPC_URL=__RPC_URL__
CHAIN_ID=__CHAIN_ID__
VAULT_ADDRESS=__VAULT_ADDRESS__
USDT_ADDRESS=__USDT_ADDRESS__
MM_KEY=0x$MM_KEY
EOF
unset MM_KEY
umask 022

(cd host && npm ci)
if [ -d mm ]; then (cd mm && npm ci); fi

cat > /etc/systemd/system/darkpool-enclave.service <<'EOF'
[Unit]
Description=Darkpool Nitro Enclave
After=nitro-enclaves-allocator.service docker.service
Requires=nitro-enclaves-allocator.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/nitro-cli run-enclave --eif-path /opt/darkpool/enclave.eif --enclave-cid 16 --cpu-count 2 --memory 1536
ExecStop=/usr/bin/nitro-cli terminate-enclave --all
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/darkpool-vsock-bridge.service <<'EOF'
[Unit]
Description=Darkpool TCP->vsock bridge
After=darkpool-enclave.service
Requires=darkpool-enclave.service
[Service]
ExecStart=/usr/bin/socat TCP-LISTEN:5005,bind=127.0.0.1,fork,reuseaddr VSOCK-CONNECT:16:5005
Restart=always
[Install]
WantedBy=multi-user.target
EOF
# The enclave reaches only KMS: vsock port 8000 -> kms.<region>:443, TLS and SigV4 terminate inside the enclave.
cat > /etc/nitro_enclaves/darkpool-vsock-proxy.yaml <<'EOF'
allowlist:
- {address: kms.__REGION__.amazonaws.com, port: 443}
EOF
cat > /etc/systemd/system/darkpool-kms-proxy.service <<'EOF'
[Unit]
Description=Darkpool vsock proxy to KMS only
[Service]
ExecStart=/usr/bin/vsock-proxy 8000 kms.__REGION__.amazonaws.com 443 --config /etc/nitro_enclaves/darkpool-vsock-proxy.yaml
Restart=always
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/darkpool-host.service <<'EOF'
[Unit]
Description=Darkpool host
After=darkpool-vsock-bridge.service darkpool-kms-proxy.service
Requires=darkpool-vsock-bridge.service
[Service]
WorkingDirectory=/opt/darkpool/app/host
EnvironmentFile=/etc/darkpool/host.env
Environment=HOME=/root
ExecStart=/usr/local/bin/npm start
Restart=always
[Install]
WantedBy=multi-user.target
EOF
UNITS="darkpool-kms-proxy darkpool-enclave darkpool-vsock-bridge darkpool-host"
if [ -d mm ]; then
cat > /etc/systemd/system/darkpool-mm.service <<'EOF'
[Unit]
Description=Darkpool market maker
After=darkpool-host.service
[Service]
WorkingDirectory=/opt/darkpool/app/mm
EnvironmentFile=/etc/darkpool/mm.env
Environment=HOME=/root
ExecStart=/usr/local/bin/npm start
Restart=always
[Install]
WantedBy=multi-user.target
EOF
UNITS="$UNITS darkpool-mm"
fi
systemctl daemon-reload
for u in $UNITS; do systemctl enable --now "$u"; done

# signal success only once /health answers
for i in $(seq 1 90); do
  if curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then echo "health OK after $i tries"; signal 0; echo "== bootstrap done"; exit 0; fi
  sleep 5
done
echo "health never answered"; journalctl -u darkpool-enclave -u darkpool-vsock-bridge -u darkpool-host --no-pager | tail -50
false
