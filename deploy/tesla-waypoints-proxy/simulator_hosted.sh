#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ -r /etc/secrets/flowad-simulator.env ]]; then
  set -a
  source /etc/secrets/flowad-simulator.env
  set +a
fi
export TESLA_ENVIRONMENT=SIMULATOR
export TESLA_SIMULATOR_FLEET_ORIGIN=http://127.0.0.1:8090
export TESLA_SIMULATOR_LOOPBACK=true

workspace="$(mktemp -d)"
pids=()
cleanup() {
  if (( ${#pids[@]} )); then
    kill "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
  rm -f "$workspace/test-key.pem"
  rmdir "$workspace"
}
trap cleanup EXIT
trap 'exit 0' TERM INT
printf '%s' "${TESLA_SIMULATOR_KEY_B64:?Missing simulator key}" | base64 -d > "$workspace/test-key.pem"
unset TESLA_SIMULATOR_KEY_B64
export TESLA_SIMULATOR_KEY_FILE="$workspace/test-key.pem"

env -u TESLA_SIMULATOR_GATEWAY_SECRET PORT=8090 /flowad-vcp fleet & pids+=("$!")
env -u TESLA_SIMULATOR_GATEWAY_SECRET -u TESLA_SIMULATOR_FLEET_SECRET PORT=8091 /flowad-vcp & pids+=("$!")
env -u TESLA_SIMULATOR_GATEWAY_SECRET -u TESLA_SIMULATOR_FLEET_SECRET PORT=8092 /flowad-vcp reference & pids+=("$!")
env -u TESLA_SIMULATOR_GATEWAY_SECRET -u TESLA_SIMULATOR_FLEET_SECRET PORT=8093 /flowad-vcp python & pids+=("$!")
env -u TESLA_SIMULATOR_FLEET_SECRET -u TESLA_SIMULATOR_PROXY_SECRET /flowad-vcp gateway & pids+=("$!")
wait -n
