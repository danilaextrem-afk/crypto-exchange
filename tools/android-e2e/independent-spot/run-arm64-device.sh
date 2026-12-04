#!/usr/bin/env bash
# Runs the existing Spot lifecycle on a USB-connected device using the signed ARM64 QA artifact.
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: run-arm64-device.sh EXTRACTED_ARTIFACT_DIR ADB_SERIAL EVIDENCE_DIR' \
    'Requires Node.js 22.13+, adb, apksigner, apkanalyzer, and Maestro on PATH.' \
    'Use a fresh native-spot-loopback-arm64 artifact and a device dedicated to QA.' \
    'The existing Maestro flow clears only the VeltriX Sandbox app state.'
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

if [[ "$#" == 1 && "$1" == --help ]]; then usage; exit 0; fi
if [[ "$#" != 3 ]]; then usage >&2; exit 2; fi

artifact=$1
serial=$2
output_parent=$3
info="$artifact/build-info.txt"
apk="$artifact/VeltriX-e2e.apk"
app_id=com.veltrix.app.sandbox
repo_root=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
[[ -f "$info" && -f "$apk" ]] || fail 'The extracted artifact must contain build-info.txt and VeltriX-e2e.apk.'

commit=$(sed -n 's/^commit=//p' "$info")
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail 'Invalid commit in build-info.txt.'
[[ $(sed -n 's/^abi=//p' "$info") == arm64-v8a ]] || fail 'The artifact must declare arm64-v8a.'
digest=$(sed -nE 's/^([0-9a-f]{64})  VeltriX-e2e[.]apk$/\1/p' "$info")
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid APK checksum in build-info.txt.'
actual_digest=$(node -e 'const fs = require("node:fs"); const crypto = require("node:crypto"); console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));' "$apk")
[[ "$actual_digest" == "$digest" ]] || fail 'APK checksum does not match build-info.txt.'
[[ $(unzip -Z1 "$apk" | awk -F/ '/^lib\/[^/]+\/[^/]+\.so$/ {print $2}' | sort -u) == arm64-v8a ]] || fail 'The APK does not contain only ARM64 native code.'
[[ $(apkanalyzer manifest application-id "$apk") == "$app_id" ]] || fail 'The APK package is not VeltriX Sandbox.'

mkdir -p "$output_parent"
evidence=$(mktemp -d "$output_parent/spot-arm64.XXXXXX")
apksigner verify --print-certs "$apk" > "$evidence/signing.txt"
cp "$info" "$evidence/build-info.txt"
adb_device=(adb -s "$serial")
[[ $("${adb_device[@]}" get-state) == device ]] || fail 'The requested ADB device is not ready.'
device_abis=$("${adb_device[@]}" shell getprop ro.product.cpu.abilist | tr -d '\r')
[[ ",$device_abis," == *,arm64-v8a,* ]] || fail 'The requested device does not advertise arm64-v8a.'
"${adb_device[@]}" shell getprop ro.product.model > "$evidence/device-model.txt"
"${adb_device[@]}" shell getprop ro.build.version.release > "$evidence/android-version.txt"

# Refuse to reuse a server that happens to be listening on the artifact's fixed port.
origin=http://127.0.0.1:8080
if curl --silent --max-time 2 --output /dev/null "$origin/health"; then
  fail 'Port 8080 already responds. Stop the other service before running the isolated test.'
fi

scratch=$(mktemp -d)
backend_pid=
reverse_added=0
cleanup() {
  if [[ "$reverse_added" == 1 ]]; then
    "${adb_device[@]}" reverse --remove tcp:8080 >/dev/null 2>&1 || true
  fi
  if [[ -n "$backend_pid" ]]; then
    kill "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" 2>/dev/null || true
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Use the artifact's commit even when the working tree has moved or contains local edits.
fixtures=tools/android-e2e/independent-spot
git -C "$repo_root" archive "$commit" backend/src backend/package.json "$fixtures" | tar -xf - -C "$scratch"
(
  cd "$scratch/backend"
  exec env -i PATH="$PATH" HOST=127.0.0.1 PORT=8080 LIVE_TRADING_ENABLED=false \
    INDEPENDENT_SPOT_SANDBOX=1 EMAIL_VERIFICATION=off PASSWORD_SCRYPT_COST=14 \
    node --experimental-strip-types --disable-warning=ExperimentalWarning src/dev/run-fake.ts
) > "$evidence/backend.log" 2>&1 &
backend_pid=$!
curl --fail --silent --show-error --retry 20 --retry-delay 1 --retry-connrefused --max-time 2 \
  "$origin/health" > /dev/null
kill -0 "$backend_pid" || fail "The isolated backend stopped. See $evidence/backend.log."
node "$scratch/$fixtures/seed.mjs"

# The same lifecycle runs on x86_64 in CI. The signed phone APK has its own package identity.
flow="$scratch/$fixtures/flow.yaml"
[[ $(head -n 1 "$flow") == 'appId: com.veltrix.app' ]] || fail 'Unexpected app ID declaration in the shared Spot flow.'
sed "1s/^appId: com[.]veltrix[.]app$/appId: $app_id/" "$flow" > "$scratch/phone-flow.yaml"
"${adb_device[@]}" reverse --no-rebind tcp:8080 tcp:8080
reverse_added=1
"${adb_device[@]}" install -r "$apk"
maestro --device "$serial" test "$scratch/phone-flow.yaml" --format junit \
  --output "$evidence/spot.junit.xml" --test-output-dir "$evidence"
printf 'ARM64 Spot QA evidence: %s\n' "$evidence"
