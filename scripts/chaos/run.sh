#!/usr/bin/env bash
# Chaos run against a fresh stack. Source versions are frozen, so the ONLY real changes are the
# manual /control/advance calls in the LLM phases; any other change event is a false change.
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="$(pwd)/.chaos-out"; mkdir -p "$OUT"
PHASES=$OUT/phases.tsv
: > "$PHASES"
src() { curl -s -X POST "localhost:4002/control/$1" -d "$2" >/dev/null; }
llm() { curl -s -X POST "localhost:4001/control/$1" -d "$2" >/dev/null; }
phase() { printf '%s\t%s\n' "$(date -u +%FT%T.%3NZ)" "$1" >> "$PHASES"; echo "== $1"; }
CLEAN='{"versionIntervalSeconds":0,"errorRate":0,"timeoutRate":0,"slowRate":0,"partialRate":0,"rateLimitPerSecond":5,"latencyMinMs":50,"latencyMaxMs":300}'

docker compose down -v >/dev/null 2>&1
POLL_INTERVAL_SECONDS=5 LLM_DAILY_CAP=6 LLM_TIMEOUT_MS=3000 docker compose up -d --build --wait >/dev/null 2>&1
src reset '{}'; src configure "$CLEAN"; llm reset '{}'
for id in acme-crm north-analytics ferry-pay orbit-hr lumen-docs nope-co; do
  curl -s -o /dev/null -X POST localhost:4000/api/competitors -H 'content-type: application/json' -d "{\"id\":\"$id\"}"
done

phase baseline;        sleep 15
phase partial;         src configure '{"partialRate":1}'; sleep 20; src configure '{"partialRate":0}'
phase errors;          src configure '{"errorRate":1}'; sleep 25; src configure '{"errorRate":0}'
phase hangs;           src configure '{"timeoutRate":1,"timeoutMs":3000}'; sleep 25; src configure '{"timeoutRate":0}'
phase slow;            src configure '{"slowRate":1,"slowMs":8000}'; sleep 12
phase restart;         docker compose restart app >/dev/null 2>&1; sleep 15; src configure '{"slowRate":0}'
phase ratelimit;       src configure '{"rateLimitPerSecond":1}'; sleep 25; src configure '{"rateLimitPerSecond":5}'
phase mixed_defaults;  src configure '{"errorRate":0.03,"timeoutRate":0.01,"timeoutMs":3000,"slowRate":0.05,"partialRate":0.03}'; sleep 30
src configure "$CLEAN"; sleep 10

# Real changes, one per LLM failure mode. Cap is 6 calls.
phase llm_slow_acme_price;     llm configure '{"latencyMs":5000}'; src advance '{"id":"acme-crm","steps":2}'; sleep 75
phase llm_fail_once_north;     llm configure '{"latencyMs":0,"failNext":1}'; src advance '{"id":"north-analytics","steps":1}'; sleep 30
phase llm_ok_orbit;            src advance '{"id":"orbit-hr","steps":2}'; sleep 15
phase llm_capped_acme_tagline; src advance '{"id":"acme-crm","steps":1}'; sleep 15
phase delist_ferry;            src advance '{"id":"ferry-pay","steps":2}'; sleep 20
phase relist_ferry;            src advance '{"id":"ferry-pay","steps":2}'; sleep 15
phase end
curl -s localhost:4002/control/stats | jq -c '{byStatus}' > "$OUT/source-stats.json"
curl -s localhost:4001/control/stats > "$OUT/llm-stats.json"
docker compose logs app --no-log-prefix > "$OUT/app.log" 2>&1
echo done
