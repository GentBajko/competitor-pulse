# CompetitorPulse

Tracks competitor product listings over time. When a listing changes in a way that matters, an LLM explains the change in plain English.

More detail: [docs/decisions.md](docs/decisions.md) has every decision with its reasoning (D1–D14), and [docs/source-notes.md](docs/source-notes.md) has what I found probing the provided services.

## Run it

```bash
docker compose up
```

That starts Postgres, the provided listing source and mock LLM (unmodified, from `files/`), and the app. The app applies migrations on startup and serves the UI and API at http://localhost:4000.

Compose polls every 60 s so changes show up quickly. The production default is 900 s.

| Service | Host port |
| --- | --- |
| App (UI + `/api`) | 4000 |
| Mock LLM | 4001 |
| Listing source | 4002 |
| Postgres | 55432 |

## Pointing it at a different source or LLM

Everything is configured through environment variables, validated on startup. Put them in a `.env` file next to `docker-compose.yml` (see [.env.example](.env.example)) or set them in the shell. The URLs must be reachable from inside the app container; `host.docker.internal` reaches the host machine.

```bash
# your own listing source
SOURCE_BASE_URL=http://host.docker.internal:5002 docker compose up

# a real LLM: any OpenAI-compatible API, e.g. OpenRouter
LLM_BASE_URL=https://openrouter.ai/api/v1 LLM_API_KEY=sk-or-... LLM_MODEL=openai/gpt-4o-mini docker compose up
```

**LLM used:** the provided mock, which is the default. Its "summaries" echo the start of the diff it receives. OpenRouter support follows its documented API and is covered by tests against a fake server, but I haven't run it with a real key.

Other settings:

| Variable | Default |
| --- | --- |
| `POLL_INTERVAL_SECONDS` | 900 |
| `SOURCE_RATE_LIMIT_PER_SECOND` | 5 (we use 80% of it) |
| `SOURCE_TIMEOUT_MS` | 10000 |
| `LLM_DAILY_CAP` | 2000 calls per UTC day |
| `LLM_TIMEOUT_MS` | 15000 |

## Main decisions

- **What counts as a change** (D1, D10). Only title, tagline, price and description are compared, after normalisation:
  - HTML entities are decoded, whitespace is collapsed, and case doesn't count.
  - Price is parsed into amount, currency, per-seat and period, so `$39/mo` and `USD 39 per month` are the same, and `$0/mo` is `Free`.
  - A listing with a field missing, or a price that can't be parsed, is marked *incomplete*: it is stored but never compared. If the same field stays incomplete for 3 polls in a row (say the price becomes "Contact sales"), that counts as a change.
  - A competitor counts as removed after two not-found polls in a row.
  - *Considered instead:* hashing the raw response, which changes on every request; and fuzzy matching, which misses one-word edits such as "now free".
- **Rate limit** (D10). One limiter is shared by every request, because the source's limit is global.
  - It spaces requests evenly at 80% of the limit, which leaves room for retries.
  - A 429 pauses all requests until its `Retry-After`.
  - 5xx errors and timeouts get two retries with backoff.
  - *Considered instead:* allowing short bursts up to the source's full limit. They leave no room for retries.
- **Scheduling from the database** (D11, D14).
  - Due competitors are claimed oldest first with `FOR UPDATE SKIP LOCKED`, and each one's next poll time is pushed forward before it is fetched.
  - The claim is also a 60 s lease, so a competitor is never polled twice at once. If a poller crashes or is restarted, the competitor is picked up again; it can miss one poll but is never polled twice.
  - Under overload, every competitor falls behind by the same amount.
  - *Considered instead:* an in-memory timer per competitor. It doubles polls on restart and doesn't work with more than one instance.
- **Storage** (D11).
  - Every poll gets a small row, including unchanged, incomplete and failed ones.
  - Listing content is stored once per distinct version.
  - Each poll is saved in a single transaction, with the competitor row locked.
  - *Considered instead:* storing the full listing on every poll, which costs roughly 10× the space for the same information.
- **Summaries are written after the poll is saved** (D12).
  - A separate worker summarises saved changes and sends the LLM only the diff.
  - The daily cap counts every call, retries included, with one atomic counter in Postgres.
  - Over the cap, a change gets no summary and is never backfilled.
  - Retryable failures get 3 tries; garbage answers are not retried.
  - The UI always shows the diff, plus a sentence explaining why there's no summary.
  - *Considered instead:* summarising inside the poll, where an LLM outage would stall polling.
- **API** (D13). It follows the brief's contract exactly, with additions:
  - `summaryReason` and the field diff on every snapshot.
  - Pagination via `?limit`, `?before` and an `X-Next-Cursor` header, so the response body stays the brief's array.
  - An id the source doesn't know is accepted, polled and shown as "not found at source", because competitors come and go.
  - Deleting stops polling but keeps the history.
- **Stack** (D2–D9).
  - TypeScript, run directly by Node 26 with no build step.
  - Fastify and Drizzle, with drizzle-kit migrations applied on startup under an advisory lock.
  - React and Vite.
  - One shared Zod contract package used by both backend and frontend.
  - Tests run against real Postgres with Testcontainers.

## When the numbers don't fit

**6,000 competitors every 15 minutes is 6.7 req/s, but the source allows 5.**
- We use 4 req/s, which is 80% of the limit, to leave headroom for retries. That gives a full cycle of 6,000 / 4 = 1,500 s, so **each competitor is polled about every 25 minutes**, not 15.
- Because the most overdue competitors are polled first, every competitor gets the same slower interval; none are starved.
- To actually reach 15 minutes I would poll in tiers rather than spend more requests. Polling the ~1,500 competitors that change most often every 15 minutes and the rest hourly needs about 2.9 req/s.
- Or I would ask the source for a higher limit. There are no ETags, so conditional requests can't save anything.

**2,000 LLM calls a day.**
- Only real content changes ever reach the LLM. Noise, format variants, incomplete and failed polls never do, and removed/returned changes get fixed text.
- The cap is enforced per call, retries included. Changes over the cap still show their diff, with the reason, and are never backfilled, so tomorrow's budget goes to tomorrow's changes.
- If real change volume regularly goes over 2,000, the next steps would be:
  - reusing the summary for a repeated transition (A→B→A tagline flips);
  - fixed text for price-only changes;
  - several diffs per call.

**90 days of every poll is about 52M rows** (6,000 × 96 polls a day × 90 days).
- Poll rows are small, about 100 bytes: outcome, event, timestamps and a pointer to the listing version. The content itself is stored once per distinct version.
- That comes to roughly 5–8 GB with indexes.
- Timeline pages use keyset pagination on an index matching the cursor, so older pages cost the same as the first.
- The competitor list reads last-poll and last-change fields stored on each competitor's row, so it never scans history.

## Left out on purpose

- **Pruning old polls.** At this scale I'd partition `polls` by month and drop partitions older than the retention window.
- **Separate poller and API processes.** It's the same code, and the claim design already supports several pollers. The rate limiter is per process, though, so several pollers would each need 1/N of the limit, or a limiter shared through Postgres.
- **Tiered polling and summary reuse,** described above.
- **Re-baselining after a normalisation change.** Bumping the normalisation version would make every competitor report one false change.
- **Frontend unit tests.** The UI was checked end to end in a browser against the live stack, and the contract it relies on is tested on the backend.
- **Auth, styling and cloud deployment.**

## Tools used

I used Claude Opus 5.5 (Medium effort) via the Claude Desktop app.

**Where I changed what the AI proposed.** After probing the source, the AI proposed a definition of "a change that matters", and I changed three parts of it:
- It compared text case-sensitively; I made case changes not count.
- It fell back to comparing the raw price string when a price couldn't be parsed; I made an unparseable price mark the listing incomplete instead, because guessing could create false changes.
- It treated a single 404 as a delisting; I required two in a row.

The originals and the amendments are recorded in D1.

## Development

```bash
npm install
docker compose up -d postgres listing-source mock-llm
npm run dev:backend    # http://localhost:4000
npm run dev:frontend   # http://localhost:5173, proxies /api
npm run check          # typecheck, lint, format, tests (tests need Docker)
```

`scripts/chaos/run.sh` re-runs the failure-mode test described in D14.

API, with full schemas in [contract/src/index.ts](contract/src/index.ts):

```
GET    /api/competitors                       -> [Competitor]
POST   /api/competitors     { "id": string }  -> 201 (400 invalid, 409 already tracked)
DELETE /api/competitors/:id                   -> 204 (404 not tracked)
GET    /api/competitors/:id/snapshots         -> [Snapshot], newest first; ?limit, ?before, X-Next-Cursor
```
