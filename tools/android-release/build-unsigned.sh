#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
: "${EXPO_PUBLIC_VELTRIX_API_URL:?Public API URL required}" "${GITHUB_SHA:?Build commit required}"
tools="${ANDROID_HOME:?Android SDK required}/build-tools/35.0.0"

npm ci --prefix mobile
npm audit --omit=dev --audit-level=critical --prefix mobile
mkdir -p unsigned-android
npm sbom --prefix mobile --omit=dev --sbom-format=cyclonedx --sbom-type=application > unsigned-android/mobile-npm.cdx.json
(cd mobile && ./node_modules/.bin/expo prebuild --platform android --no-install --clean)
bash tools/android-release/pin-gradle.sh mobile/android/gradle/wrapper

python3 - <<'PYTHON'
from pathlib import Path
import re
path = Path('mobile/android/app/build.gradle')
source, count = re.subn(r"(release \{[^{}]*?)^[ \t]*signingConfig signingConfigs\.debug[ \t]*\n",
                        r"\1", path.read_text(), count=1, flags=re.M | re.S)
if count != 1:
    raise SystemExit('Expected the Expo template release signing stanza.')
path.write_text(source)
PYTHON

(
  cd mobile/android
  built=false
  for attempt in 1 2 3 4; do
    if ./gradlew --no-daemon -PreactNativeArchitectures=arm64-v8a,x86_64 assembleRelease bundleRelease; then
      built=true
      break
    fi
    if [ "$attempt" -lt 4 ]; then sleep "$((attempt * 30))"; fi
  done
  "$built"
  ./gradlew --no-daemon :app:dependencies --configuration releaseRuntimeClasspath > ../../unsigned-android/android-runtime.txt
)

cp mobile/android/app/build/outputs/apk/release/app-release-unsigned.apk unsigned-android/unsigned.apk
cp mobile/android/app/build/outputs/bundle/release/app-release.aab unsigned-android/unsigned.aab
"$tools/aapt2" dump badging unsigned-android/unsigned.apk
bundle=$(mktemp)
trap 'rm -f -- "$bundle"' EXIT
unzip -p unsigned-android/unsigned.apk assets/index.android.bundle > "$bundle"
grep -aFq -- "$EXPO_PUBLIC_VELTRIX_API_URL" "$bundle"
if grep -aqE 'sk-ant-|gsk_[A-Za-z0-9]{20}|x-api-key|api\.anthropic\.com|api\.groq\.com|api\.resend\.com|OPS_TOKEN|AI_API_KEY' "$bundle"; then
  echo 'Secret-like string in Android bundle' >&2
  exit 1
fi

cd unsigned-android
printf '%s\n' "$GITHUB_SHA" > COMMIT
sha256sum unsigned.apk unsigned.aab mobile-npm.cdx.json android-runtime.txt COMMIT > SHA256SUMS.txt
