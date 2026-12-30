#!/usr/bin/env bash
# Optional, explicitly opt-in live read-only checks (never run by `bun test`).
# Performs ONLY:
#   - one read-only GET <facilitator>/supported (default https://facilitator.pieverse.io/v2)
#   - read-only JSON-RPC for Kite testnet + mainnet (eth_chainId, eth_call,
#     eth_getCode, eth_getStorageAt; block tag "latest"; at most 9 requests each)
# It never calls /verify or /settle, never sends payment headers or credentials,
# never signs or broadcasts a transaction, and never writes on-chain state.
#
# Usage:
#   bash scripts/live-readonly.sh [out-dir]     # default: <repo>/live-reports
#   BUN=/path/to/bun bash scripts/live-readonly.sh /tmp/x402-live
#   bash scripts/live-readonly.sh --help
#
# Writes facilitator.json, chain-check-testnet.json and
# chain-check-mainnet.json into <out-dir> (JSON reports via --out).
# All three commands are attempted even if an earlier one fails; the script
# exits 0 only if all three exited 0, otherwise 1 (a failing command's real
# exit code 1/2 is logged; nothing is masked with `|| true`).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: bash scripts/live-readonly.sh [out-dir]

Runs the opt-in read-only live checks and writes JSON reports to <out-dir>:
  facilitator.json            bun src/cli.ts facilitator --format json --out <out-dir>/facilitator.json
  chain-check-testnet.json    bun src/cli.ts chain-check --network testnet --format json --out <out-dir>/chain-check-testnet.json
  chain-check-mainnet.json    bun src/cli.ts chain-check --network mainnet --format json --out <out-dir>/chain-check-mainnet.json

<out-dir> defaults to <repo>/live-reports (relative paths resolve from the repo root).
Requires outbound network access to facilitator.pieverse.io and the Kite RPC hosts.
All three commands are attempted even if one fails; exit code is 0 only if all three exit 0.
EOF
}

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
esac

cd "$ROOT"

BUN="${BUN:-bun}"
OUT_DIR="${1:-$ROOT/live-reports}"
mkdir -p "$OUT_DIR"

failures=0

print_summary() {
  local file="$1"
  "$BUN" -e '
    import { existsSync, readFileSync } from "node:fs";
    const file = process.argv[1];
    if (!existsSync(file)) {
      console.log("  summary: (no report written)");
      process.exit(0);
    }
    const report = JSON.parse(readFileSync(file, "utf8"));
    const s = report.summary ?? {};
    console.log(`  summary: verdict=${s.verdict ?? "?"} pass=${s.pass ?? 0} warn=${s.warn ?? 0} fail=${s.fail ?? 0} total=${s.total ?? 0}`);
    if (Array.isArray(report.findings)) {
      console.log(`  findings: ${report.findings.map((f) => `${f.id}:${f.status}`).join(" ")}`);
    }
  ' "$file"
}

run_check() {
  local name="$1"; shift
  local report_file="$OUT_DIR/$name.json"
  echo "== x402-doctor live read-only check: ${name} =="
  local code=0
  if "$BUN" "$ROOT/src/cli.ts" "$@" --format json --out "$report_file"; then
    code=0
  else
    code=$?
  fi
  if [ "$code" -eq 0 ]; then
    echo "-- ${name}: exit=${code} report=${report_file}"
  else
    echo "-- ${name}: exit=${code} (check failed) report=${report_file}" >&2
    failures=$((failures + 1))
  fi
  if ! print_summary "$report_file"; then
    echo "  summary: (could not read report)"
  fi
}

run_check facilitator facilitator
run_check chain-check-testnet chain-check --network testnet
run_check chain-check-mainnet chain-check --network mainnet

echo "live read-only reports in ${OUT_DIR}:"
ls -l "$OUT_DIR"

if [ "$failures" -ne 0 ]; then
  echo "live read-only checks: ${failures} of 3 command(s) exited non-zero" >&2
  exit 1
fi
echo "live read-only checks passed: 3/3 commands exited 0"
