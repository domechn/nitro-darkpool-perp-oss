#!/usr/bin/env bash
# Runs infra/deploy.sh against shims for aws, npm and npx to check the PCR0 allowlist gate. Usage: bash infra/test/deploy-gate.test.sh
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
T=$(mktemp -d); mkdir -p "$T/bin" "$T/infra"
cp "$REPO/infra/deploy.sh" "$T/infra/"; echo "{}" > "$T/infra/cdk-outputs.json"
cat > "$T/bin/aws" <<'EOF'
#!/bin/bash
case "$*" in
  *"get-parameter --name /nitro-darkpool/pcr0-allow"*) [ -n "${FAKE_ALLOW:-}" ] && echo "$FAKE_ALLOW" || exit 255 ;;
  *"get-parameter --name /nitro-darkpool/pcr "*) echo "{\"PCR0\":\"$FAKE_PCR0\"}" ;;
  *put-parameter*) echo "PUT $*" >> "$LOGF" ;;
esac
EOF
printf '#!/bin/bash\nexit 0\n' > "$T/bin/npm"
printf '#!/bin/bash\necho "DEPLOY $*" | grep -o "pcr0Allow=[^ ]*" >> "$LOGF"\n' > "$T/bin/npx"
chmod +x "$T/bin/"*
A=$(printf 'a%.0s' {1..96}); B=$(printf 'b%.0s' {1..96})
run() { export LOGF="$T/log"; : > "$LOGF"; PATH="$T/bin:$PATH" ALLOWED_CIDR=203.0.113.0/24 "$@" bash "$T/infra/deploy.sh" > "$T/out" 2>&1; rc=$?; [ -n "${SHOW:-}" ] && cat "$T/out" >&2; echo "rc=$rc $(grep -c PUT "$LOGF") put, last $(tail -1 "$LOGF" | cut -c1-30)"; }
fail=0
check() { local want="$1"; shift; local got; got=$(run "$@"); case "$got" in $want) echo "PASS $want";; *) echo "FAIL want $want got $got"; fail=1;; esac; }
check "rc=1 0 put*"  /usr/bin/env FAKE_PCR0=$A                                  # new PCR0, no EXPECT, no trust: refuse
check "rc=1 0 put*"  /usr/bin/env FAKE_PCR0=$A EXPECT_PCR0=$B                   # mismatch: refuse
check "rc=0 1 put*"  /usr/bin/env FAKE_PCR0=$A EXPECT_PCR0=0x$(echo $A | tr a-f A-F)             # match (0x, upper case): allowlist
check "rc=0 1 put*"  /usr/bin/env FAKE_PCR0=$A TRUST_INSTANCE_PCR0=1            # explicit shortcut
check "rc=0 0 put*"  /usr/bin/env FAKE_PCR0=$A FAKE_ALLOW=$A                    # already allowlisted: nothing to do
rm -rf "$T"; exit $fail
