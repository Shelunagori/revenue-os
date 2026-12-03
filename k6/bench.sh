#!/usr/bin/env bash
# Runs every k6 scenario RUNS times (default 3) and writes reports/k6-<name>-run<i>.json
# (+ the wallet verifier per run). `pnpm arch:facts` publishes the median of the runs.
#
# Needs: the API on $API_URL started against a database nothing else uses, with high rate
# limits (RATE_LIMIT_GLOBAL_PER_MIN=1000000 RATE_LIMIT_AUTH_PER_MIN=100000), and
# ENV_FILE pointing at that API's env file (for the fixture / drain / verify scripts).
set -euo pipefail
cd "$(dirname "$0")/.."
RUNS=${RUNS:-3}
API_URL=${API_URL:-http://host.docker.internal:4000}
ENV_FILE=${ENV_FILE:?set ENV_FILE to the API env file}
mkdir -p reports
api() { (cd apps/api && npx tsx --env-file="$ENV_FILE" "src/scripts/$1.ts" "${@:2}"); }
for i in $(seq 1 "$RUNS"); do
  echo "== run $i/$RUNS"
  api k6-fixture > k6/fixture.json
  tenant=$(node -p "require('./k6/fixture.json').tenantId")
  docker run --rm -v "$PWD/k6:/k6" -v "$PWD/reports:/reports" -w /k6 -e API_URL="$API_URL" \
    grafana/k6:0.54.0 run --quiet --summary-export="/reports/k6-wallet-race-run$i.json" wallet-race.js | grep -E "http_req_duration\.|http_req_failed" || true
  api k6-drain "$tenant" > /dev/null
  api k6-verify "$tenant" > "reports/k6-wallet-verify-run$i.json"
  docker run --rm -v "$PWD/k6:/k6" -v "$PWD/reports:/reports" -w /k6 -e API_URL="$API_URL" \
    -e RATE=800 -e DURATION=30s \
    grafana/k6:0.54.0 run --quiet --summary-export="/reports/k6-webhooks-run$i.json" webhooks.js | grep -E "http_req_duration\.|http_req_failed" || true
  docker run --rm -v "$PWD/k6:/k6" -v "$PWD/reports:/reports" -w /k6 -e API_URL="$API_URL" \
    -e VUS=30 -e DURATION=60s \
    grafana/k6:0.54.0 run --quiet --summary-export="/reports/k6-dashboard-run$i.json" dashboard.js | grep -E "http_req_duration\.|http_req_failed" || true
done
