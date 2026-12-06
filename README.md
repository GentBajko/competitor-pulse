# CompetitorPulse

Tracks competitor product listings over time and uses an LLM to explain, in plain English, what changed between consecutive snapshots.

Decisions are recorded in [docs/decisions.md](docs/decisions.md), and the observed behaviour of the provided services in [docs/source-notes.md](docs/source-notes.md).

## Run it

```bash
docker compose up
```

This starts Postgres, the provided listing source and mock LLM (unmodified, from `files/`), and the app. The app applies database migrations on startup, then serves the UI and API at http://localhost:4000.

| Service | Host port |
| --- | --- |
| App (UI + `/api`) | 4000 |
| Mock LLM | 4001 |
| Listing source | 4002 |
| Postgres | 55432 |

## API

The four routes from the brief, plus extra fields:

```
GET    /api/competitors                      -> [Competitor]      200
POST   /api/competitors      { "id": string } -> Competitor        201 (400 invalid id, 409 already tracked)
DELETE /api/competitors/:id                                        204 (404 not tracked)
GET    /api/competitors/:id/snapshots        -> [Snapshot]        200, newest first (404 unknown)
GET    /api/health                           -> { status, database }
```

- **Snapshots:** each has the brief's fields, plus `summaryReason` (why `summary` is null), `changes` (the field diff), `outcome`, `event`, `summaryStatus` and `detail`.
- **Pagination:** use `?limit=` (default 50, max 200) and `?before=<cursor>`. The next cursor is in the `X-Next-Cursor` response header.
- **Schemas:** [contract/src/index.ts](contract/src/index.ts) has the full definitions.

## Configuration

Everything is set through environment variables. For `docker compose`, put overrides in a `.env` file next to `docker-compose.yml` (see [.env.example](.env.example)) or export them in your shell. Empty values fall back to the defaults.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOURCE_BASE_URL` | `http://listing-source:4002` in compose | Listing source base URL |
| `LLM_BASE_URL` | `http://mock-llm:4001/v1` in compose | OpenAI-compatible API base URL, including `/v1` |
| `LLM_API_KEY` | none | API key for a real provider; the mock ignores it |
| `LLM_MODEL` | `mock-llm` | Model name sent to the provider |
| `POLL_INTERVAL_SECONDS` | `900` (compose: `60`) | How often each competitor is polled |
| `SOURCE_RATE_LIMIT_PER_SECOND` | `5` | Max requests per second to the source, across all competitors |
| `SOURCE_TIMEOUT_MS` | `10000` | Timeout per source request |
| `LLM_DAILY_CAP` | `2000` | Max LLM calls per day, across all competitors |
| `LLM_TIMEOUT_MS` | `15000` | Timeout per LLM call |
| `LOG_LEVEL` | `info` | Pino log level |

The app validates every variable on startup and exits with a readable message if one is invalid.

### Pointing at a different listing source or LLM

Set `SOURCE_BASE_URL` and/or `LLM_BASE_URL` to URLs reachable from inside the app container. For example, to use a source that runs on your host machine on port 5002:

```bash
SOURCE_BASE_URL=http://host.docker.internal:5002 docker compose up
```

`host.docker.internal` resolves to the host on Linux too, because the compose file maps it. The provided `listing-source` and `mock-llm` containers still start, but the app doesn't use them.

### LLM

The default is the provided mock LLM. Its "summaries" just echo the start of the diff it was sent, which is enough to see the pipeline working. For real summaries, point the app at any OpenAI-compatible provider. For example, with OpenRouter:

```bash
LLM_BASE_URL=https://openrouter.ai/api/v1 LLM_API_KEY=sk-or-... LLM_MODEL=openai/gpt-4o-mini docker compose up
```

Only the diff (changed fields, before and after) is sent to the model. Calls are capped by `LLM_DAILY_CAP` per UTC day, with retries counted. A change that gets no summary still shows its diff and a sentence saying why.

## Development

Requires Node.js 24 or later; the repo pins 26 in `.nvmrc`. The backend runs its TypeScript sources directly with Node's built-in type stripping, so there is no build step for it.

```bash
npm install
docker compose up -d postgres listing-source mock-llm   # dependencies only
npm run dev:backend    # http://localhost:4000, restarts on change, applies migrations
npm run dev:frontend   # http://localhost:5173, proxies /api to the backend
```

Run outside Docker, the backend uses localhost defaults: Postgres on 55432, source on 4002, LLM on 4001. It doesn't read `.env`.

| Command | What it does |
| --- | --- |
| `npm run check` | Typecheck, lint, format check and tests: everything CI would run |
| `npm test` | Tests. Database tests start a throwaway Postgres 18 with Testcontainers, so Docker must be running |
| `npm run db:generate -- --name <name>` | Generate a migration from `backend/src/db/schema.ts` |
| `npm run db:migrate` | Apply migrations once (the app also does this on startup) |

## Layout

```
contract/   Zod schemas for the HTTP API, shared by backend and frontend
backend/    Fastify API, Drizzle schema and migrations (backend/drizzle)
frontend/   React + Vite UI
files/      Provided listing source and mock LLM, unmodified
docs/       Decisions and notes
```
