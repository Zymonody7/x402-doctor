#!/usr/bin/env bash
# Build the standalone single-file x402-doctor binary with `bun build --compile`.
#
# Usage:
#   bash scripts/build-binary.sh [--outfile <path>] [--clean] [--smoke] [<outfile>]
#
# The compiled binary embeds the Bun runtime and every zero-dependency
# TypeScript source under src/, so it runs without Bun, node_modules or any
# network access. Default output: dist/x402-doctor (git-ignored).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENTRY="$ROOT/src/cli.ts"
OUTFILE="$ROOT/dist/x402-doctor"
CLEAN=0
RUN_SMOKE=0

usage() {
  cat <<'EOF'
Usage: bash scripts/build-binary.sh [options] [<outfile>]

Builds a standalone single-file x402-doctor executable from src/cli.ts using
`bun build --compile` (Bun >= 1.4; zero runtime dependencies, no install step).

Options:
  --outfile <path>   write the binary to <path> (default: dist/x402-doctor;
                     a positional <outfile> argument does the same)
  --clean            remove the whole dist/ directory before building
                     (otherwise only an existing target binary is replaced)
  --smoke            run scripts/smoke-binary.sh against the built binary
  -h, --help         show this help

Environment:
  BUN                Bun executable to use (default: bun)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --outfile)
      [ "$#" -ge 2 ] || { echo "error: --outfile requires a path" >&2; exit 2; }
      OUTFILE="$2"
      shift 2
      ;;
    --outfile=*)
      OUTFILE="${1#--outfile=}"
      shift
      ;;
    --clean)
      CLEAN=1
      shift
      ;;
    --smoke)
      RUN_SMOKE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if [ "$#" -gt 0 ]; then
        OUTFILE="$1"
        shift
      fi
      if [ "$#" -gt 0 ]; then
        echo "error: unexpected argument: $1" >&2
        exit 2
      fi
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      OUTFILE="$1"
      shift
      ;;
  esac
done

[ -n "$OUTFILE" ] || { echo "error: outfile path must not be empty" >&2; exit 2; }

BUN="${BUN:-bun}"
command -v "$BUN" >/dev/null 2>&1 || {
  echo "error: Bun executable not found: $BUN (Bun >= 1.4 is required to build)" >&2
  exit 2
}
[ -f "$ENTRY" ] || { echo "error: entry point not found: $ENTRY" >&2; exit 2; }

# Resolve a relative outfile against the caller's working directory.
case "$OUTFILE" in
  /*) ;;
  *) OUTFILE="$PWD/$OUTFILE" ;;
esac

if [ "$CLEAN" -eq 1 ]; then
  rm -rf "$ROOT/dist"
fi
mkdir -p "$(dirname "$OUTFILE")"
rm -f "$OUTFILE"

# Bun 1.4.5 leaves a large hidden `.<hash>-00000000.bun-build` temp file in
# the build process's working directory even after a successful compile, so
# compile from a throwaway cwd and remove it via the EXIT trap.
WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/x402-doctor-build.XXXXXX")"
cleanup() { rm -rf "$WORK_TMP"; }
trap cleanup EXIT INT TERM

echo "Building x402-doctor single-file binary"
echo "  entry   : $ENTRY"
echo "  outfile : $OUTFILE"
echo "  bun     : $("$BUN" --version)"

( cd "$WORK_TMP" && "$BUN" build --compile "$ENTRY" --outfile "$OUTFILE" )

[ -f "$OUTFILE" ] || { echo "error: build did not produce $OUTFILE" >&2; exit 1; }
chmod +x "$OUTFILE" 2>/dev/null || true

size_bytes="$(wc -c < "$OUTFILE" | tr -d '[:space:]')"
size_human="$(du -h "$OUTFILE" | awk '{print $1}')"
echo "Built $OUTFILE (${size_human}, ${size_bytes} bytes)"

if [ "$RUN_SMOKE" -eq 1 ]; then
  bash "$ROOT/scripts/smoke-binary.sh" --bin "$OUTFILE"
fi
