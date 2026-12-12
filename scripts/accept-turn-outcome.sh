#!/usr/bin/env bash
set -euo pipefail
: "${PLIUNA_REVIEW_GATEWAY_KEY:?Set the local gateway key}"
[[ $# == 3 ]] || { echo 'Usage: bash scripts/accept-turn-outcome.sh FROZEN-BASELINE FROZEN-CASES OUTPUT' >&2; exit 2; }
workspace=$(cd -- "$(dirname -- "$0")/.." && pwd)
baseline=$(cd -- "$1" && pwd)
[[ "$baseline" != "$workspace" && -f "$baseline/package.json" && -d "$baseline/src" && -e "$baseline/node_modules" ]] || exit 2
mkdir -p -- "$3"
output=$(cd -- "$3" && pwd)
[[ ! -e "$output/matrix-started" ]] || { echo 'Choose a new output directory to start another complete matrix.' >&2; exit 2; }
touch "$output/matrix-started"
cp -- "$2" "$output/cases.json"
collector=tests/unit/learning-material-revision-live.test.ts
cp -- "$workspace/$collector" "$output/frozen-collector.ts"
cp -- "$output/frozen-collector.ts" "$baseline/$collector"
cp -- "$workspace"/tests/helpers/acceptance-{capacity,observation,wire}.ts "$baseline/tests/helpers/"
candidate=$(mktemp -d "${TMPDIR:-/tmp}/pliuna-declared-candidate.XXXXXX")
cp -R -- "$workspace/src" "$workspace/tests" "$workspace/package.json" "$workspace/vitest.config.ts" "$workspace/tsconfig.json" "$candidate/"
for folder in native reference-plugins node_modules; do ln -s "$workspace/$folder" "$candidate/$folder"; done
cp -- "$output/frozen-collector.ts" "$candidate/$collector"
printf 'baseline: %s\ncandidate: %s\n' "$baseline" "$candidate" > "$output/source-roots.txt"
status=0
for round in 1 2; do
  order=(baseline candidate)
  if [[ $round == 2 ]]; then order=(candidate baseline); fi
  for model in glm5.3-flash deepseek-v4.1-flash; do
    for variant in "${order[@]}"; do
      root=$baseline protocol=baseline
      if [[ $variant == candidate ]]; then root=$candidate protocol=declared-v1; fi
      stem="$output/$variant-r$round-$model"
      printf 'Starting %s\n' "$(basename -- "$stem")"
      result=0
      (cd -- "$root" && ELECTRON_RUN_AS_NODE=1 PLIUNA_AGENT_TURN_OUTCOME="$protocol" PLIUNA_REVISION_HOLDOUT=1 \
        PLIUNA_REVISION_HOLDOUT_CASES="$output/cases.json" PLIUNA_REVISION_HOLDOUT_MODEL="gettokens/$model" \
        PLIUNA_REVISION_HOLDOUT_RESULT="$stem.json" node_modules/.bin/electron node_modules/vitest/vitest.mjs \
        run --pool=forks "$collector") > "$stem.log" 2>&1 || result=$?
      printf '%s\n' "$result" > "$stem.exit"
      if [[ $result != 0 ]]; then status=1; fi
    done
  done
done
exit "$status"
