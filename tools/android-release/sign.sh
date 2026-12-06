#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 077

input=${1:?Unsigned artifact directory required}
output=${2:?Output directory required}
tools=${ANDROID_BUILD_TOOLS:?Android build-tools directory required}
: "${KEYSTORE_BASE64:?Signing keystore required}" "${KEYSTORE_PASSWORD:?Signing password required}"
: "${KEY_ALIAS:?Signing alias required}" "${SIGNER_SHA256:?Expected signing certificate SHA-256 required}"
fingerprint=${SIGNER_SHA256,,}
[[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid certificate pin' >&2; exit 1; }

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
printf '%s' "$KEYSTORE_BASE64" | base64 --decode > "$scratch/keystore"
unset KEYSTORE_BASE64

cert=$(keytool -exportcert -alias "$KEY_ALIAS" -keystore "$scratch/keystore" -storepass:env KEYSTORE_PASSWORD | sha256sum)
[[ "${cert%% *}" == "$fingerprint" ]] || { echo 'Signing certificate pin mismatch' >&2; exit 1; }

"$tools/zipalign" -f -P 16 4 "$input/unsigned.apk" "$scratch/aligned.apk"
"$tools/apksigner" sign --ks "$scratch/keystore" --ks-key-alias "$KEY_ALIAS" \
  --ks-pass env:KEYSTORE_PASSWORD --key-pass env:KEYSTORE_PASSWORD \
  --out "$scratch/VeltriX.apk" "$scratch/aligned.apk"
apk_cert=$("$tools/apksigner" verify --print-certs "$scratch/VeltriX.apk" | sed -n 's/^Signer #[0-9]* certificate SHA-256 digest: //p')
[[ "$apk_cert" == "$fingerprint" ]] || { echo 'APK signer mismatch' >&2; exit 1; }
"$tools/zipalign" -c -P 16 4 "$scratch/VeltriX.apk"

# JDK :env takes an environment variable NAME, never its secret value.
# Production signing passwords are injected by the protected release environment.
jarsigner -keystore "$scratch/keystore" -storepass:env KEYSTORE_PASSWORD -keypass:env KEYSTORE_PASSWORD \
  -signedjar "$scratch/VeltriX.aab" "$input/unsigned.aab" "$KEY_ALIAS"
jarsigner -verify -strict -keystore "$scratch/keystore" -storepass:env KEYSTORE_PASSWORD "$scratch/VeltriX.aab" "$KEY_ALIAS"

mkdir -p "$output"
cp "$scratch/VeltriX.apk" "$scratch/VeltriX.aab" "$input/mobile-npm.cdx.json" "$input/android-runtime.txt" "$input/COMMIT" "$output/"
(cd "$output" && sha256sum VeltriX.apk VeltriX.aab mobile-npm.cdx.json android-runtime.txt COMMIT > SHA256SUMS.android.txt)
