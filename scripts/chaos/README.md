# Chaos run

`run.sh` starts a fresh stack (`docker compose down -v`!) with 5 s polls, an LLM cap of 6 and a
3 s LLM timeout, freezes the source's versions, then uses the `/control` endpoints to apply one
failure mode at a time: incomplete listings, 5xx, hangs, slow responses, an app restart, a 1 req/s
rate limit, the default fault mix, a slow LLM, a failing LLM and the cap. The only real changes are
the manual `/control/advance` calls at the end, so any other change event is a false change.

`analyze.sh` prints every event with its phase, outcomes per phase, polling cadence (including
overlapping fetches), summary states and the API's `summaryReason` for every change without a
summary. Output goes to `.chaos-out/`. Takes about 7 minutes.
