#!/usr/bin/env bash
# Run only against a local, disposable release candidate: no credentials or live orders.
set -euo pipefail
base="${1:-http://127.0.0.1:8080}"
[[ "$base" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || { echo 'Use a loopback smoke server only' >&2; exit 2; }
request() { curl --fail --silent --show-error --max-time 10 "$base$1"; }
health="$(curl -fsS --retry 20 --retry-all-errors --retry-delay 1 --max-time 2 "$base/health")"
jq -e '.ok == true and .data.status == "ok"' <<< "$health" >/dev/null
request /v1/exchange/availability | jq -e '.ok == true and (.data.capabilities | keys == ["deposits", "funding", "futures", "spot", "transfers", "withdrawals"] and all(.[]; .state == "CLOSED"))' >/dev/null
request /manifest.webmanifest | jq -e '.display == "standalone"' >/dev/null
html="$(request /)"
bundle="$(grep -oE 'src="/?_expo/static/js/web/[^" ]+\.js"' <<< "$html" | sed -E 's|^src="/?([^" ]+)"$|/\1|' | sed -n '1p')"
test -n "$bundle"
mime="$(curl -fsS --max-time 20 -o /dev/null -w '%{content_type}' "$base$bundle")"
[[ "$mime" =~ ^(text|application)/javascript([\;].*)?$ ]]
# A protected operator endpoint must not be exposed in this credential-free smoke stack.
code="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base/v1/ops/metrics")"
test "$code" = 404
printf 'RC package smoke passed: health, closed capabilities, manifest, JS asset, ops isolation\n'
