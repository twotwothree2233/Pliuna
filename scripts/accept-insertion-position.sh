#!/usr/bin/env bash
set -euo pipefail
: "${PLIUNA_REVIEW_GATEWAY_KEY:?Set the local gateway key}"
[[ $# == 4 ]] || { echo 'Usage: bash scripts/accept-insertion-position.sh SOURCE FROZEN-CASES OUTPUT baseline|candidate' >&2; exit 2; }
root=$(cd -- "$1" && pwd)
[[ -f "$root/package.json" && -e "$root/node_modules" ]]
cases=$(cd -- "$(dirname -- "$2")" && pwd)/$(basename -- "$2")
mkdir -p -- "$3"
output=$(cd -- "$3" && pwd)
variant=$4
[[ "$variant" == baseline || "$variant" == candidate ]]
collector=tests/unit/learning-material-revision-live.test.ts
[[ ! -e "$output/$variant-gpt-6-luna.json" ]] || { echo 'Use a new output directory for a new matrix.' >&2; exit 2; }
cd -- "$root"
export ELECTRON_RUN_AS_NODE=1 PLIUNA_INSERTION_ACCEPTANCE=1 PLIUNA_REVISION_HOLDOUT=1 PLIUNA_REVISION_HOLDOUT_CASES="$cases"
unset PLIUNA_ACCEPTANCE_CONTEXT_TOKENS PLIUNA_ACCEPTANCE_OUTPUT_TOKENS PLIUNA_ACCEPTANCE_CAPACITY_DIAGNOSTIC
status=0
for model in gpt-6-luna deepseek-v4.1-flash glm5.3-flash; do
  stem="$output/$variant-$model"
  protocol=declared-v1
  # Luna is not on the current gateway's verified required-action route.
  if [[ "$model" == gpt-6-luna ]]; then protocol=baseline; fi
  printf '%s %s (%s)\n' "$variant" "$model" "$protocol"
  result=0
  PLIUNA_AGENT_TURN_OUTCOME="$protocol" PLIUNA_REVISION_HOLDOUT_MODEL="gettokens/$model" PLIUNA_REVISION_HOLDOUT_RESULT="$stem.json" \
    node_modules/.bin/electron node_modules/vitest/vitest.mjs run --pool=forks "$collector" > "$stem.log" 2>&1 || result=$?
  printf '%s\n' "$result" > "$stem.exit"
  if [[ "$result" != 0 ]]; then status=1; fi
done
exit "$status"
