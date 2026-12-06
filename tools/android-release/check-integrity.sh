#!/usr/bin/env bash
set -euo pipefail

directory=${1:?Artifact directory required}
expected=${2:?Manifest SHA-256 required}
files=(unsigned.apk unsigned.aab mobile-npm.cdx.json android-runtime.txt COMMIT)
actual=$(sha256sum "$directory/SHA256SUMS.txt")
[[ "${actual%% *}" == "$expected" ]] || { echo 'Artifact manifest digest mismatch' >&2; exit 1; }

cd "$directory"
for file in "${files[@]}"; do
  [[ -f "$file" && ! -L "$file" ]] || { echo "Missing or invalid artifact file: $file" >&2; exit 1; }
done
sha256sum "${files[@]}" | cmp -s - SHA256SUMS.txt || {
  echo 'Artifact payload digest mismatch' >&2
  exit 1
}
[[ $(cat COMMIT) == "${GITHUB_SHA:?Expected build commit required}" ]] || {
  echo 'Build commit mismatch' >&2
  exit 1
}
