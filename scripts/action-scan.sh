#!/usr/bin/env bash
# Entry point used by action.yml. Can also be run locally for testing:
#   ACTION_PATH=$PWD INPUT_URL=http://127.0.0.1:4020/v1/weather \
#   INPUT_FORMAT=json GITHUB_OUTPUT=/tmp/gh-output RUNNER_TEMP=/tmp \
#   bash scripts/action-scan.sh
set -uo pipefail

: "${ACTION_PATH:?ACTION_PATH is required}"
: "${INPUT_URL:?INPUT_URL is required}"

INPUT_FORMAT="${INPUT_FORMAT:-human}"
INPUT_TIMEOUT="${INPUT_TIMEOUT:-8000}"
RUNNER_TEMP="${RUNNER_TEMP:-/tmp}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-/dev/null}"

args=(scan "$INPUT_URL" --format "$INPUT_FORMAT" --timeout "$INPUT_TIMEOUT")

if [ -n "${INPUT_PAYMENT:-}" ]; then
  args+=(--payment "$INPUT_PAYMENT")
fi
case "${INPUT_GENERATE_PAYMENT:-false}" in
  true|TRUE|1|yes) args+=(--generate-payment) ;;
esac
case "${INPUT_FAIL_ON_WARN:-false}" in
  true|TRUE|1|yes) args+=(--fail-on-warn) ;;
esac
if [ -n "${INPUT_CONFIG:-}" ]; then
  args+=(--config "$INPUT_CONFIG")
fi

if [ "$INPUT_FORMAT" = "json" ]; then
  extension="json"
elif [ "$INPUT_FORMAT" = "sarif" ]; then
  extension="sarif"
else
  extension="txt"
fi
report_file="$RUNNER_TEMP/x402-doctor-report.$extension"

set +e
bun "$ACTION_PATH/src/cli.ts" "${args[@]}" > "$report_file" 2>&1
code=$?
set -e

cat "$report_file"
{
  echo "exit-code=$code"
  echo "report-file=$report_file"
} >> "$GITHUB_OUTPUT"

exit "$code"
