#!/usr/bin/env bash
# Start a local PolkaJAM testnet, build the plugport-kv blob, deploy it, and
# write the service id to .local/service.json.
#
#   scripts/local-testnet.sh            start, build, deploy (testnet keeps running)
#   scripts/local-testnet.sh stop       stop the testnet this script started
#
# Pinned to PolkaJAM v0.2.0 in .tools/ (protocol 0.8.1, matches jam-pvm-common 0.2.0).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PJ="${POLKAJAM_DIR:-$ROOT/.tools/polkajam-v0.2.0/polkajam-v0.2.0-linux-x86_64}"
STATE="$ROOT/.local"
mkdir -p "$STATE"

if [[ "${1:-}" == "stop" ]]; then
    if [[ -f "$STATE/testnet.pid" ]]; then
        kill "$(cat "$STATE/testnet.pid")" 2>/dev/null || true
        rm -f "$STATE/testnet.pid"
        echo "testnet stopped"
    fi
    exit 0
fi

[[ -x "$PJ/polkajam-testnet" ]] || { echo "PolkaJAM not found at $PJ (see docs/07-local-testnet.md)"; exit 1; }

# PolkaVM's fast recompiler needs unprivileged userfaultfd, which WSL and
# many distros turn off. Fall back to the interpreter: slower, but gas
# accounting is identical. Set POLKAVM_BACKEND=compiler to force the fast path.
if [[ -z "${POLKAVM_BACKEND:-}" && "$(cat /proc/sys/vm/unprivileged_userfaultfd 2>/dev/null || echo 0)" != "1" ]]; then
    export POLKAVM_BACKEND=interpreter
    echo "vm.unprivileged_userfaultfd is off: using the PVM interpreter"
fi

if ! "$PJ/jamt" list >/dev/null 2>&1; then
    echo "starting polkajam-testnet (log: $STATE/testnet.log)"
    setsid nohup "$PJ/polkajam-testnet" >"$STATE/testnet.log" 2>&1 < /dev/null &
    echo $! >"$STATE/testnet.pid"
    for _ in $(seq 1 60); do "$PJ/jamt" list >/dev/null 2>&1 && break; sleep 2; done
    "$PJ/jamt" list >/dev/null 2>&1 || { echo "testnet did not come up; see $STATE/testnet.log"; exit 1; }
fi

echo "building plugport-kv blob"
(cd "$ROOT/rust" && cargo jam-build -p plugport-service --out-dir "$STATE")
BLOB="$STATE/plugport-service.jam"

echo "deploying $BLOB"
ID=$((16#$("$PJ/jamt" create-service --raw "$BLOB" "${ENDOWMENT:-10000000000}")))  # printed as hex
echo "{ \"serviceId\": $ID, \"rpc\": \"ws://localhost:19800\" }" >"$STATE/service.json"
echo "plugport-kv deployed as service $ID"
