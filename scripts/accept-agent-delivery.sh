#!/usr/bin/env bash
set -euo pipefail
: "${PLIUNA_REVIEW_GATEWAY_KEY:?Set the local gateway key}"
if [[ $# == 2 && $2 == --matrix ]]; then
  failed=0
  for round in 1 2; do
    order=(baseline candidate)
    if [[ $round == 2 ]]; then order=(candidate baseline); fi
    for model in glm5.3-flash deepseek-v4.1-flash; do
      for variant in "${order[@]}"; do
        bash "$0" "$1" "$variant" "$round" "$model" || failed=1
      done
    done
  done
  exit "$failed"
fi
[[ $# == 4 ]] || { echo 'usage: bash scripts/accept-agent-delivery.sh OUTPUT baseline|candidate ROUND MODEL' >&2; exit 2; }
workspace=$(cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p -- "$1"
output=$(cd -- "$1" && pwd)
variant=$2 round=$3 model=$4
case "$variant" in baseline|candidate) ;; *) exit 2;; esac
case "$round" in 1|2) ;; *) exit 2;; esac
case "$model" in glm5.3-flash|deepseek-v4.1-flash) ;; *) exit 2;; esac
cd -- "$workspace"
root=$(mktemp -d "${TMPDIR:-/tmp}/pliuna-agent-delivery.XXXXXX")
if [[ $variant == baseline ]]; then git archive 5732197 | tar -xf - -C "$root"
else cp -R src tests native reference-plugins package.json vitest.config.ts tsconfig.json "$root/"
fi
cp tests/unit/learning-material-revision-live.test.ts "$root/tests/unit/"
cp tests/helpers/acceptance-{capacity,observation,wire}.ts "$root/tests/helpers/"
for item in node_modules native reference-plugins; do
  [[ -e "$root/$item" ]] || ln -s "$workspace/$item" "$root/$item"
done
node -e 'const fs=require("node:fs"); const files=process.argv.slice(1); console.log(JSON.stringify(files.flatMap(path=>JSON.parse(fs.readFileSync(path,"utf8")))))' \
  tests/holdout/delivery-outcomes-unseen.json tests/holdout/delivery-outcomes-regression.json > "$root/original.json"
if [[ -f tests/holdout/agent-delivery-unseen.json ]]; then
  node -e 'const fs=require("node:fs"); console.log(JSON.stringify(process.argv.slice(1).flatMap(path=>JSON.parse(fs.readFileSync(path,"utf8")))))' \
    "$root/original.json" tests/holdout/agent-delivery-unseen.json > "$root/cases.json"
else cp "$root/original.json" "$root/cases.json"
fi
cp "$root/cases.json" "$output/cases.json"
cd -- "$root"
stem="$output/$variant-r$round-$model"
echo "Starting $(basename -- "$stem") in $root"
status=0
ELECTRON_RUN_AS_NODE=1 PLIUNA_REVISION_HOLDOUT=1 PLIUNA_REVISION_HOLDOUT_CASES="$root/cases.json" \
  PLIUNA_REVISION_HOLDOUT_MODEL="gettokens/$model" PLIUNA_REVISION_HOLDOUT_RESULT="$stem.json" \
  node_modules/.bin/electron node_modules/vitest/vitest.mjs run --pool=forks \
  tests/unit/learning-material-revision-live.test.ts > "$stem.log" 2>&1 || status=$?
echo "$status" > "$stem.exit"
exit "$status"
