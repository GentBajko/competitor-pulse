# Source notes: listing source and mock LLM

Observed on 2026-12-06 by black-box probing over HTTP, about 6,000 requests in total. For the listing source I used its README plus HTTP. The mock LLM has no README, so I read its header docstring and then checked everything over HTTP. I did not read either server's code or `listings.json`.

The graders run their own instances with different fixtures and settings. Everything below describes *this* build. Treat the numbers as examples and handle each kind of behaviour, not these exact values.

---

## 1. Listing source (`http://localhost:4002`)

### 1.1 Routes and ids

| Request | Result |
| --- | --- |
| `GET /listings/:id` | `200` listing, `404`, `429`, `5xx`, or no response at all |
| `GET /health` | `200 {"ok":true}` |
| Any other route, or any method other than `GET` (including `HEAD`, and `GET` on a `POST` control route) | `404 {"error":"not_found"}` |

- Ids must match exactly and are case-sensitive. `ACME-CRM`, `acme-crm/`, `%20acme-crm` and `acme-crm/extra` all return 404.
- The path is percent-decoded (`acme%2Dcrm` returns 200), and query strings are ignored.
- The source has no endpoint that lists ids. Only `/control/stats` exposes them, and that is a dev tool.

### 1.2 Shape of a 200 response

The body is always a JSON object with `content-type: application/json`. There are no `ETag`, `Last-Modified` or `Cache-Control` headers, so conditional GETs can't save rate-limit budget.

| Field | Kind | Notes |
| --- | --- | --- |
| `title`, `tagline`, `price`, `description` | **listing** | Always strings when present, and the only fields we need. Price is a display string (see 1.4). The README's fixture format stores price as `{amount, currency, period}`, so parse it defensively in case another build sends the object. |
| `id` | echo | Always equals the requested id. |
| `requestId` | noise | A UUID, different on every request. |
| `renderedAt` | noise | Server clock at render time, within 1 s of the `Date` header. Not when the content changed. |
| `viewerCount` | noise | Random integer from 0 to 199. |
| `cache` | noise | `{hit: bool (~50/50), ageSeconds: 0–299}`, random. |
| `promoBanner` | noise | Random on each request: `null` or one of 4 strings (e.g. "Spring sale: 20% off annual plans"). Every competitor draws from the same pool. |

- With `noise:false` the body is exactly `{id,title,tagline,price,description}`, and the keys come back in a fixed order. With noise on, **key order is shuffled on every request**.
- Compare the listing fields only. Hashing the raw body or the parsed object would report a change on every poll.

### 1.3 Text format variants (`formatVariants`)

Each of `title`, `tagline` and `description` gets **at most one** variant per response, independently of the other fields. From 7,740 text values:

| Variant | Example | Share |
| --- | --- | --- |
| none | `Acme CRM` | 48% |
| padded | `"  Acme CRM "` | 14.5% |
| trailing newline | `"Acme CRM\n"` | 14% |
| first space becomes `&nbsp;` (always the first space) | `Acme&nbsp;CRM` | 13.5% |
| one or more internal spaces doubled | `Track  leads  & deals` | 8% |
| `&` becomes `&amp;` (only when the text contains `&`) | `leads &amp; deals` | 1.8% |

Only `&nbsp;` and `&amp;` appeared as entities. No literal U+00A0 appeared, and I saw no case changes or Unicode tricks. The only non-ASCII character was `€` in prices.

### 1.4 Price format variants

Each price value comes back in one of four renderings:

| Canonical (variants off) | Seen with variants on |
| --- | --- |
| `$39/mo` | `$39/mo` · `$39.00/mo` · `$39 / month` · `USD 39 per month` |
| `€8/seat/mo` | `€8/seat/mo` · `€8.00/seat/mo` · `€8 / seat / month` · `EUR 8 per seat per month` |
| `€96/yr` | `€96/yr` · `€96.00/yr` · `€96 / year` · `EUR 96 per year` |
| `Free` | `Free` · `Free forever` · **`$0/mo`** |

`$0/mo` also comes back for orbit-hr, whose paid prices were in EUR. For a free price, ignore currency and period.

**Check:** I ran a simple canonicalisation over 2,580 noisy responses: decode entities, collapse whitespace, trim, and parse price into `(amount, currency, per-seat, period)` with amount 0 meaning free. It produced exactly one value per (competitor, version), 31 of 31 groups. Each value matched the ground truth fetched with `noise:false, formatVariants:false`.

### 1.5 Versions: what real changes look like

- The source has a single global clock. Every `versionIntervalSeconds` (120 s by default), **all competitors move forward one version together**. `POST /control/advance` shifts one competitor's offset without resetting the clock. After the last version the listing stays the same.
- **Many version bumps change nothing.** In this build, every competitor's last version is identical to the one before it.

Real changes in this build. These are examples for writing tests only; don't hardcode them:

| Competitor | Version-by-version changes |
| --- | --- |
| acme-crm | v1 none · v2 **price $39→$29/mo** · v3 **tagline rewritten** · v4 none · v5 description gains "Now with AI follow-up reminders." · v6 description gains "…and a free plan for solo founders." · v7 none |
| north-analytics | **tagline flips between the same two strings** at v1, v2, v3, v4 and v5 (A→B→A→B→A→B) · v6 description adds "session replay" · v7 none |
| ferry-pay | v1 none · **v2–v3 delisted (404)** · v4 back, **identical to v1** · v5 price $49→$59/mo · v6 tagline and description rewritten · v7 none |
| orbit-hr | v1 none · v2 description adds "payroll exports" · v3 €8→€10/seat/mo · v4 **pricing model change: €10/seat/mo → €96/yr flat** · v5 none · v6 **becomes Free**, new tagline, description adds "Free for teams under 10." · v7 none |
| lumen-docs | Only one version. It never changes, which makes it a useful control. |

### 1.6 Incomplete listings (`partialRate`, `partialNext`)

- The status is still `200`. **Exactly one** of the four listing fields is broken, chosen uniformly. It is either a **missing key**, `null` or `""`, each about a third of the time. Across about 800 forced partials I never saw two fields broken at once, and never a whitespace-only value.
- Partials combine with noise and format variants. I saw 2.3% partials at default settings (the configured rate is 3%).
- `partialNext` is one global counter shared by all ids.
- **Risk:** a partial looks exactly like "the competitor removed their tagline". If a single response is treated as the truth, every partial becomes a false change, and the next complete response becomes a second false change that restores the field.

### 1.7 Not listed or unknown (404)

- A delisted competitor returns `404 {"error":"not_found"}`. That response is **byte-identical** to the one for an unknown id, an unknown route or a wrong method. The source gives us no way to distinguish them.
- **Consequence:** a wrong `SOURCE_URL` path makes every competitor look delisted. `GET /health` is the only way to check that the base URL is right.
- 404s are deterministic. Listed ids never returned a 404 in about 3,000 requests, because fault injection only uses 5xx.
- 404s still consume rate-limit budget (see 1.9).

### 1.8 Failures

| Kind | What the client sees |
| --- | --- |
| `500` | `application/json` `{"error":"internal_error"}` |
| `502` | **`text/html`** `<html><body><h1>502 Bad Gateway</h1></body></html>` |
| `503` | `application/json` `{"error":"service_unavailable"}`, **no `Retry-After`** |
| Hang (`timeoutRate`, `timeoutNext`) | The request is accepted but no bytes are sent. The socket closes after `timeoutMs` (60 s by default). curl reports "Empty reply from server". Node `fetch` rejects with `TypeError: fetch failed`, cause `UND_ERR_SOCKET` "other side closed". Other requests are not blocked. `/control/stats` counts it as `"timeout"`. |
| Slow (`slowRate`, `slowMs`) | The whole response takes `slowMs` (8 s by default) instead of the normal 50–800 ms. **This applies to errors too**: a 500 can take 8 s. |

- With `errorRate:1` the three 5xx statuses come up in roughly equal thirds.
- `failNext`, `timeoutNext` and `partialNext` are global counters. The order of checks is: rate limit first (a 429 doesn't use up `failNext`), then fault injection, then id lookup (an unknown id under `failNext` gets a 5xx, not a 404).

Outcome mix at **default settings**, from 400 requests paced at 4.5 req/s with a 12 s client timeout:

| Outcome | Share | Latency |
| --- | --- | --- |
| 200 complete | 95.0% | p50 446 ms, p95 8.0 s |
| 200 partial | 2.3% | |
| 500 / 502 | 2.3% | some take 8 s |
| Hang, hit the 12 s client timeout | 0.5% | |
| 429 | 0% | |

Across all 200s: p50 446 ms, p90 752 ms, p99 8.0 s.

### 1.9 Rate limit

The limiter is a **global token bucket**. Its capacity equals `rateLimitPerSecond` (5 by default), and it refills at `rateLimitPerSecond` tokens per second across all ids.

| Experiment | Result |
| --- | --- |
| 20 concurrent requests | 5 × 200, 15 × 429 |
| 10 req/s for 3 s | The first 9 succeed (5 burst + refill), then 200 and 429 strictly alternate, which is 5/s |
| 50 req/s for 2 s while already limited | 11 of 100 succeed, about 200 ms apart. **429s don't consume tokens, and there's no penalty** |
| 5 unknown ids, then 1 valid id | 404 ×5, then **429**: 404s count |
| 5 injected 5xx, then 1 valid | **429**: 5xx count |
| 5 hung requests, then 1 valid | **429**: hung requests count |
| 20 × `/control/stats`, then 5 listings | all 200: control calls don't count |
| Wait exactly `Retry-After`, then retry | 200 |
| Paced at 5.0 req/s for 5 s, and at 4 req/s | 0 × 429 |

- The 429 body is `{"error":"rate_limited"}`. `Retry-After` is in **whole seconds, rounded up**: 1 at 5 req/s and at 1 req/s, 2 at 0.5 req/s. That's coarser than the real wait, which is about 200 ms at 5 req/s.
- Every attempt costs a token whatever its outcome, so **retries come out of the same budget as first polls**.

### 1.10 Control endpoints (all exercised)

| Endpoint | Behaviour |
| --- | --- |
| `GET /control/stats` | `{requests, byStatus, byCompetitor:{id:{requests,byStatus}}, versions:{id:{index,of}}, settings, seed}`. `byStatus` includes `"timeout"`. |
| `POST /control/configure` | Partial update; returns `{settings}` with all settings. Returns **400** for an unknown key (`Unknown setting: bogus`), a wrong type (`errorRate must be a number >= 0`), a rate outside [0,1], a non-boolean `noise`, invalid JSON, or a non-object body. An empty body is a no-op. Not validated: integer counters (`failNext:1.5` is accepted). `rateLimitPerSecond:0` blocks everything. |
| `POST /control/advance` | `{id?, steps?=1}`; without `id`, every competitor moves. Returns `404 {"error":"Unknown competitor: x"}` for an unknown id. Steps clamp to [0, last]. **Negative steps move backwards.** A non-integer `steps` returns 400. Returns `{versions}`. |
| `POST /control/reset` | Restores the default settings, sets every version back to 0, clears the stats and restarts the version clock. Returns `{settings}`. |

To repeat a run, start the server with `SEED=<n>`. It prints its seed at startup, and `/control/stats` reports it too.

---

## 2. Mock LLM (`http://localhost:4001`)

### 2.1 Request and response

- The only model route is `POST /v1/chat/completions`, so **the base URL must include `/v1`**. `/chat/completions`, `/v1/models`, `/v1/completions` and GET requests all return `404 {"error": "not found"}`. `GET /health` returns `{"status":"ok"}`, which the docstring doesn't mention.
- The response has the OpenAI `chat.completion` shape: `id: "mock-chatcmpl-<ms>"`, `object`, `created`, `model: "mock-llm"` (whatever model you asked for), `choices[0].message.{role:"assistant",content}`, `finish_reason:"stop"`, and `usage` (word counts, not real tokens).
- The content is always `Mock AI summary (not a real model). Based on what you sent: "<first 160 chars of the LAST user message>"`. The system prompt and earlier messages are never echoed. Content sent as an array of parts is echoed as a Python repr.
- It does **no validation**: a request with no body, invalid JSON or no messages still gets `200` with an empty echo. A JSON body that isn't an object (e.g. `[]`) crashes the handler, and the connection closes with no response.
- It ignores `model`, `stream` (it never streams), `n`, `response_format` (it never returns JSON), `temperature` and `max_tokens`. It doesn't check the API key.

### 2.2 Controls and failure behaviour

| Endpoint | Behaviour |
| --- | --- |
| `POST /control/configure` | `{latencyMs?, failNext?}` returns `{"ok":true,"state":{callCount,latencyMs,failNext}}`. **Nothing is validated**: unknown keys are ignored, `"500"` becomes 500, negative values are accepted, `1.5` is truncated to 1, and invalid JSON is ignored with a 200. |
| `failNext: N` | The next N completions return `500 {"error":{"message":"mock-llm-server: injected failure","type":"mock_failure"}}` (OpenAI error shape). |
| `latencyMs` | A fixed delay before **every** completion, including injected failures. There's no upper limit, so the caller needs its own timeout. Concurrent requests are delayed in parallel, not queued. Control routes are never delayed. |
| `GET /control/stats` | `{"callCount":n}`, counting **successful completions only**. Failed calls are not counted. |
| `POST /control/reset` | Sets the count, latency and pending failures back to zero. |

### 2.3 What the mock cannot simulate

The mock can't produce unusable output: empty content, `finish_reason:"length"`, refusals, prose when JSON was requested, or an overlong reply. It also can't simulate provider 429s, a hang without a response, or a dropped connection, except through the non-object-body crash. Covering these needs unit tests against a fake client.

---

## 3. Implications for the design

Facts only here. The decisions themselves go in `decisions.md`.

- **Change detection has to compare canonicalised listing fields.** The canonicalisation in 1.4 is validated against ground truth.
- **A single response can't prove a field was removed or a competitor delisted.** Partial responses (1.6) look like field removals.
- **A 404 doesn't distinguish delisted from never-existed, or from a wrong base URL** (1.7). Adding an unknown id needs a policy.
- **Polling has to be paced by a client-side global token bucket at ≤ 5 req/s, dispatching requests concurrently.** A sequential loop tops out at about 1.25 req/s, because mean latency is about 0.8 s once 5% of requests take 8 s. On a 429, pause the whole dispatcher, not just one id.
- **The client needs its own timeout.** Hangs last 60 s, and slow responses take 8 s. A timeout below `slowMs` turns about 5% of polls into failures, which is a trade-off to decide.
- **Production math:** 6,000 competitors every 15 min is 6.7 req/s, which is above the 5 req/s limit. At 5 req/s a full cycle takes at least 20 min, and longer once failed attempts are retried, because retries use the same tokens.
- **LLM cap:** at about 3% partials across roughly 430k polls a day, there would be about 13k incomplete responses per day. If partials counted as changes, they alone would exceed the 2,000 calls/day cap several times over.
- **Mock LLM:** set the base URL to `…/v1`. Don't rely on JSON mode or streaming. Put the diff at the **start of the last user message**, so the mock's 160-character echo shows something meaningful. `callCount` gives an end-to-end check that unchanged polls make no LLM call.
