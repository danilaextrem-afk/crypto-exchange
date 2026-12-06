#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd "$(dirname "$0")" && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
mkdir input
export GITHUB_SHA=f463e0d
printf '%s\n' "$GITHUB_SHA" > input/COMMIT
printf '{}\n' > input/mobile-npm.cdx.json
printf 'test runtime graph\n' > input/android-runtime.txt

cat > AndroidManifest.xml <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="test.veltrix.signing">
    <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="35"/>
    <application android:hasCode="false"/>
</manifest>
XML
"${ANDROID_BUILD_TOOLS:?}/aapt2" link -I "${ANDROID_HOME:?}/platforms/android-35/android.jar" --manifest AndroidManifest.xml -o input/unsigned.apk
# The AAB fixture exercises JAR signing and verification, not Play bundle validation.
jar --create --no-manifest --file input/unsigned.aab AndroidManifest.xml

(cd input && sha256sum unsigned.apk unsigned.aab mobile-npm.cdx.json android-runtime.txt COMMIT > SHA256SUMS.txt)
digest=$(sha256sum input/SHA256SUMS.txt)
digest=${digest%% *}
bash "$scripts/check-integrity.sh" input "$digest"
if GITHUB_SHA=other bash "$scripts/check-integrity.sh" input "$digest"; then
  echo 'Wrong build commit accepted' >&2
  exit 1
fi
printf '.\n' >> input/android-runtime.txt
if bash "$scripts/check-integrity.sh" input "$digest"; then
  echo 'Changed artifact accepted' >&2
  exit 1
fi
printf 'test runtime graph\n' > input/android-runtime.txt
bash "$scripts/check-integrity.sh" input "$digest"

export KEYSTORE_PASSWORD=$(openssl rand -hex 32)
export KEY_ALIAS=veltrix-ci
if [[ ${GITHUB_ACTIONS:-} == true ]]; then
  echo "::add-mask::$KEYSTORE_PASSWORD"
fi
keytool -genkeypair -alias "$KEY_ALIAS" -keyalg RSA -keysize 2048 -validity 30 -dname CN=VeltriX-CI -keystore test.p12 -storepass:env KEYSTORE_PASSWORD
export KEYSTORE_BASE64=$(base64 -w0 test.p12)
pin=$(keytool -exportcert -alias "$KEY_ALIAS" -keystore test.p12 -storepass:env KEYSTORE_PASSWORD | sha256sum)
export SIGNER_SHA256=${pin%% *}
if SIGNER_SHA256=$(printf '0%.0s' {1..64}) bash "$scripts/sign.sh" input invalid; then
  echo 'Wrong signer accepted' >&2
  exit 1
fi
test ! -e invalid
bash "$scripts/sign.sh" input signed
(cd signed && sha256sum -c SHA256SUMS.android.txt)
