#!/usr/bin/env bash
# Smoke-test a built x402-doctor binary (default: dist/x402-doctor).
#
# Usage:
#   bash scripts/smoke-binary.sh [--bin <path>] [--mode all|quick|e2e]
#
#   quick  --version / --help, `rules --format json` (21 rules), offline
#          check-manifest + check-catalog on examples/, and negative exit codes.
#   e2e    start `<bin> mock --port 0` on 127.0.0.1, then run `<bin> scan` for
#          clean (unpaid), clean (--generate-payment) and broken sellers.
#   all    quick + e2e (default).
#
# Only localhost (127.0.0.1) is contacted. The temporary mock process and temp
# directory are always cleaned up via an EXIT trap.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="$ROOT/dist/x402-doctor"
MODE="all"

usage() {
  cat <<'EOF'
Usage: bash scripts/smoke-binary.sh [options] [all|quick|e2e]

Options:
  --bin <path>            binary to test (default: dist/x402-doctor)
  --mode all|quick|e2e    which checks to run (default: all; a positional
                          mode argument does the same)
  -h, --help              show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --bin)
      [ "$#" -ge 2 ] || { echo "error: --bin requires a path" >&2; exit 2; }
      BIN="$2"
      shift 2
      ;;
    --bin=*)
      BIN="${1#--bin=}"
      shift
      ;;
    --mode)
      [ "$#" -ge 2 ] || { echo "error: --mode requires a value" >&2; exit 2; }
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#--mode=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    all|quick|e2e)
      MODE="$1"
      shift
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      echo "error: unexpected argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  all|quick|e2e) ;;
  *) echo "error: --mode must be all, quick or e2e" >&2; exit 2 ;;
esac

case "$BIN" in
  /*) ;;
  *) BIN="$PWD/$BIN" ;;
esac

[ -f "$BIN" ] || { echo "error: binary not found: $BIN (run: bash scripts/build-binary.sh)" >&2; exit 2; }
[ -x "$BIN" ] || { echo "error: binary is not executable: $BIN" >&2; exit 2; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/x402-doctor-smoke.XXXXXX")"
MOCK_PID=""

cleanup() {
  if [ -n "$MOCK_PID" ] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1" >&2; exit 1; }

# Run a command and assert its exit code (stdout/stderr saved in $TMP/out, $TMP/err).
expect_exit() {
  local expected="$1"
  shift
  local actual=0
  "$@" >"$TMP/out" 2>"$TMP/err" || actual=$?
  if [ "$actual" -ne "$expected" ]; then
    printf 'FAIL expected exit %s, got %s: %s\n' "$expected" "$actual" "$*" >&2
    printf -- '--- stdout ---\n' >&2
    cat "$TMP/out" >&2
    printf -- '--- stderr ---\n' >&2
    cat "$TMP/err" >&2
    exit 1
  fi
}

summary_block() {
  awk '/"summary": \{/{flag=1} flag{print} flag && /\}/{flag=0}' "$1"
}

run_quick() {
  echo "== binary: $BIN"
  echo "== quick checks (offline)"

  expect_exit 0 "$BIN" --version
  grep -Eq '^x402-doctor [0-9]+\.[0-9]+\.[0-9]+$' "$TMP/out" ||
    fail "--version output unexpected: $(cat "$TMP/out")"
  [ ! -s "$TMP/err" ] || fail "--version wrote to stderr"
  pass "--version: $(cat "$TMP/out")"

  expect_exit 0 "$BIN" --help
  grep -q '^USAGE$' "$TMP/out" || fail "--help missing USAGE"
  grep -q 'x402-doctor scan <url>' "$TMP/out" || fail "--help missing scan usage"
  grep -q 'LOCAL MOCK ONLY' "$TMP/out" || fail "--help missing mock scope note"
  pass "--help: USAGE + subcommands"

  expect_exit 0 "$BIN" rules --format json
  cp "$TMP/out" "$TMP/rules.json"
  rule_count="$(grep -o '"id": "X402-[0-9][0-9][0-9]"' "$TMP/rules.json" | sort -u | wc -l | tr -d '[:space:]')"
  [ "$rule_count" -eq 21 ] || fail "rules --format json: expected 21 unique X402 ids, got $rule_count"
  grep -q '"id": "X402-001"' "$TMP/rules.json" || fail "rules missing X402-001"
  grep -q '"id": "X402-021"' "$TMP/rules.json" || fail "rules missing X402-021"
  expect_exit 0 "$BIN" rules
  grep -q 'stable rule catalog (21 rules)' "$TMP/out" || fail "rules human output missing 21-rule header"
  pass "rules --format json: 21 rules (X402-001..X402-021)"

  expect_exit 0 "$BIN" check-manifest "$ROOT/examples/service.yaml"
  grep -q 'PASS — 0 error(s) / 0 warning(s)' "$TMP/out" || fail "check-manifest did not PASS"
  pass "check-manifest examples/service.yaml: PASS"

  expect_exit 0 "$BIN" check-catalog "$ROOT/examples"
  grep -q 'filesTotal=1 filesPass=1' "$TMP/out" || fail "check-catalog summary unexpected"
  grep -q 'verdict=pass' "$TMP/out" || fail "check-catalog did not pass"
  pass "check-catalog examples: 1 pass / verdict pass"

  expect_exit 2 "$BIN"
  expect_exit 2 "$BIN" bogus-command
  expect_exit 2 "$BIN" rules --format xml
  expect_exit 2 "$BIN" check-manifest "$ROOT/examples/does-not-exist.yaml"
  pass "non-zero exit codes: usage/unknown/bad-format/missing-file all exit 2"
}

run_e2e() {
  echo "== e2e checks (local mock on 127.0.0.1)"
  local mock_log="$TMP/mock.log"

  "$BIN" mock --port 0 >"$mock_log" 2>&1 &
  MOCK_PID=$!

  local i
  for i in $(seq 1 100); do
    if grep -q '^Base URL' "$mock_log" 2>/dev/null; then
      break
    fi
    if ! kill -0 "$MOCK_PID" 2>/dev/null; then
      cat "$mock_log" >&2
      fail "mock process exited before printing Base URL"
    fi
    sleep 0.1
  done
  grep -q '^Base URL' "$mock_log" || { cat "$mock_log" >&2; fail "mock did not become ready within 10s"; }

  local base_url
  base_url="$(sed -n 's/^Base URL[[:space:]]*:[[:space:]]*//p' "$mock_log" | head -n1 | tr -d '\r')"
  printf '%s' "$base_url" | grep -Eq '^http://127\.0\.0\.1:[0-9]+$' ||
    fail "unexpected mock Base URL: $base_url"
  pass "mock started: $base_url (pid $MOCK_PID)"

  export NO_COLOR=1

  expect_exit 0 "$BIN" scan "$base_url/v1/weather" --format json
  cp "$TMP/out" "$TMP/clean.json"
  summary_block "$TMP/clean.json" | grep -q '"pass": 17' || fail "clean scan expected pass 17"
  summary_block "$TMP/clean.json" | grep -q '"fail": 0' || fail "clean scan expected fail 0"
  summary_block "$TMP/clean.json" | grep -q '"verdict": "pass"' || fail "clean scan expected verdict pass"
  pass "scan clean seller (unpaid): 17 pass / 0 fail, exit 0"

  expect_exit 0 "$BIN" scan "$base_url/v1/weather" --generate-payment --format json
  cp "$TMP/out" "$TMP/paid.json"
  summary_block "$TMP/paid.json" | grep -q '"pass": 21' || fail "paid scan expected pass 21"
  summary_block "$TMP/paid.json" | grep -q '"verdict": "pass"' || fail "paid scan expected verdict pass"
  pass "scan clean seller (--generate-payment, offline EIP-712): 21 pass / 0 fail, exit 0"

  expect_exit 1 "$BIN" scan "$base_url/v1/broken" --format json
  cp "$TMP/out" "$TMP/broken.json"
  summary_block "$TMP/broken.json" | grep -q '"fail": 7' || fail "broken scan expected fail 7"
  summary_block "$TMP/broken.json" | grep -q '"verdict": "fail"' || fail "broken scan expected verdict fail"
  pass "scan broken seller: 7 fail, exit 1 (non-zero exit propagated)"

  expect_exit 0 "$BIN" scan "$base_url/v1/weather"
  grep -q 'PASS — 17 pass / 0 warn / 0 fail' "$TMP/out" || fail "clean human scan summary unexpected"
  pass "scan clean seller (human report): PASS — 17 pass / 0 warn / 0 fail"

  kill "$MOCK_PID" 2>/dev/null || true
  wait "$MOCK_PID" 2>/dev/null || true
  MOCK_PID=""
  pass "mock stopped and cleaned up"
}

if [ "$MODE" = "all" ] || [ "$MODE" = "quick" ]; then
  run_quick
fi
if [ "$MODE" = "all" ] || [ "$MODE" = "e2e" ]; then
  run_e2e
fi

echo "Binary smoke test passed ($MODE): $BIN"
