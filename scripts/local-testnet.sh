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

if ! "$PJ/jamt" list >/dev/null 2>&1; then
    echo "starting polkajam-testnet (log: $STATE/testnet.log)"
    "$PJ/polkajam-testnet" >"$STATE/testnet.log" 2>&1 &
    echo $! >"$STATE/testnet.pid"
    for _ in $(seq 1 60); do "$PJ/jamt" list >/dev/null 2>&1 && break; sleep 2; done
    "$PJ/jamt" list >/dev/null 2>&1 || { echo "testnet did not come up; see $STATE/testnet.log"; exit 1; }
fi

echo "building plugport-kv blob"
(cd "$ROOT/rust" && cargo jam-build -p plugport-service --out-dir "$STATE")
BLOB="$STATE/plugport-service.jam"

echo "deploying $BLOB"
"$PJ/jamt" create-service "$BLOB" "${ENDOWMENT:-10000000000}" --min-memo-gas "${MIN_MEMO_GAS:-1000000}"
# jamt prints ids in hex in the first column; the newest service is last.
ID=$((16#$("$PJ/jamt" list | tail -1 | cut -f1)))
echo "{ \"serviceId\": $ID, \"rpc\": \"ws://localhost:19800\" }" >"$STATE/service.json"
echo "plugport-kv deployed as service $ID"
