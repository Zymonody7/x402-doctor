#!/usr/bin/env bash
# Read-only live verification against a real facilitator's /supported endpoint.
# NOT part of `bun test` (requires network). Performs ONE GET <url>/supported;
# never calls /verify or /settle, never signs or broadcasts a payment.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

URL="${1:-https://facilitator.pieverse.io/v2}"

echo "== x402-doctor facilitator (read-only GET ${URL}/supported) =="
bun src/cli.ts facilitator --url "$URL"
