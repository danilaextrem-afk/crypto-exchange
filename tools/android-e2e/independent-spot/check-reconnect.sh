# Run after assets-entry on the signed-in terminal, against this job's disposable server.
set -euo pipefail

read -r server_pid < "$1"
[[ "$server_pid" =~ ^[1-9][0-9]+$ ]]
flows=tools/android-e2e/independent-spot/reconnect

maestro test "$flows/connected.yaml" --format junit --output evidence/spot-connected.xml --test-output-dir evidence

# Pause the real sandbox process, leaving the app in the foreground. This exercises the
# heartbeat watchdog even when the OS keeps the WebSocket open on a silent connection.
trap 'kill -CONT "$server_pid" 2>/dev/null || true' EXIT
kill -STOP "$server_pid"
maestro test "$flows/interrupted.yaml" --format junit --output evidence/spot-interrupted.xml --test-output-dir evidence
kill -CONT "$server_pid"
trap - EXIT

maestro test "$flows/recovered.yaml" --format junit --output evidence/spot-recovered.xml --test-output-dir evidence
