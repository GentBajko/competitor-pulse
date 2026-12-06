#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="$(pwd)/.chaos-out"; mkdir -p "$OUT"
values=$(awk -F'\t' '{printf "%s(%s::timestamptz, %s)", (NR>1?",":""), "\x27"$1"\x27", "\x27"$2"\x27"}' "$OUT/phases.tsv")
psql() { docker compose exec -T postgres psql -U competitor_pulse -d competitor_pulse "$@"; }
psql <<SQL
create temp table phases(start_at timestamptz, name text);
insert into phases values $values;
create temp view p as
  select polls.*, (select name from phases ph where ph.start_at <= polls.fetched_at order by start_at desc limit 1) as phase
  from polls;

\echo '### every event (anything outside the advance phases is a false change)'
select phase, competitor_id, event, outcome, fetched_at::time(0) from p where event is not null order by fetched_at;

\echo '### outcomes per phase'
select phase, outcome, coalesce(detail, '') as detail, count(*) from p group by 1, 2, 3 order by min(fetched_at), 2;

\echo '### cadence per competitor: polls, min/max gap (s), out-of-order commits'
select competitor_id, count(*) polls,
  round(min(gap)::numeric, 1) min_gap, round(max(gap)::numeric, 1) max_gap,
  sum(case when id_order_break then 1 else 0 end) out_of_order,
  sum(case when overlapped then 1 else 0 end) overlapping_fetches
from (
  select competitor_id,
    extract(epoch from fetched_at - lag(fetched_at) over w) as gap,
    id < lag(id) over w as id_order_break,
    fetched_at - make_interval(secs => duration_ms / 1000.0) < lag(fetched_at) over w as overlapped
  from polls window w as (partition by competitor_id order by fetched_at)
) g group by 1 order by 1;

\echo '### summaries'
select p.phase, p.competitor_id, p.event, s.status, s.source, s.attempts, s.last_error
from summaries s join p on p.id = s.poll_id order by p.fetched_at;
select * from llm_usage;
SQL
echo '### API summaryReason for every changed snapshot without a summary'
for id in acme-crm north-analytics ferry-pay orbit-hr lumen-docs nope-co; do
  curl -s "localhost:4000/api/competitors/$id/snapshots?limit=200" |
    jq -r --arg id "$id" '.[] | select(.changed and .summary == null) | "\($id) \(.event) [\(.summaryStatus)] \(.summaryReason)"'
done
echo '### snapshots where summary and summaryReason are both null or both set'
for id in acme-crm north-analytics ferry-pay orbit-hr lumen-docs nope-co; do
  curl -s "localhost:4000/api/competitors/$id/snapshots?limit=200" | jq -r --arg id "$id" '.[] | select((.summary == null) == (.summaryReason == null)) | "\($id) \(.id)"'
done
echo '### source stats / llm stats / app errors'
cat "$OUT/source-stats.json" "$OUT/llm-stats.json"; echo
grep -c '"level":50' "$OUT/app.log" || true
grep '"level":50' "$OUT/app.log" | head -5 | cut -c1-300 || true
