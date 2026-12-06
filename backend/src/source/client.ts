// HTTP client for the listing source. Every attempt (retries included) takes a slot from the
// shared RateLimiter, because the source counts every request against one global limit.
// Failure modes it handles are in docs/source-notes.md 1.7–1.9.
import { sleep, type RateLimiter } from './rate-limiter.ts';

export type FailureReason =
  | 'server_error' // 5xx
  | 'timeout' // no response within timeoutMs (the source can hang for 60 s)
  | 'network' // connection refused, reset, DNS…
  | 'rate_limited' // still 429 after maxRateLimitRetries
  | 'unexpected_status' // any other non-200/404 status
  | 'invalid_json' // 200 whose body is not JSON
  | 'too_large' // body over MAX_BODY_CHARS
  | 'deadline'; // the poller gave up on the whole fetch (see POLL_DEADLINE_MS)

export type FetchOutcome =
  | { kind: 'ok'; body: unknown; attempts: number }
  | { kind: 'not_found'; attempts: number }
  | { kind: 'failed'; reason: FailureReason; detail: string; attempts: number };

export type SourceClientOptions = {
  baseUrl: string;
  limiter: RateLimiter;
  timeoutMs: number;
  /** Extra attempts after a 5xx, timeout or network error. */
  maxRetries?: number;
  /** Extra attempts after a 429; each one first waits out Retry-After. */
  maxRateLimitRetries?: number;
  /** Backoff before retry n is random in [0, backoffBaseMs * 2^n) ("full jitter"). */
  backoffBaseMs?: number;
};

/** A listing is a few hundred bytes; anything this big is broken or hostile. */
export const MAX_BODY_CHARS = 1_000_000;

const DEFAULT_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Retry-After is either delay-seconds or an HTTP date. */
function retryAfterMs(header: string | null, now: number): number {
  if (header === null) return DEFAULT_RETRY_AFTER_MS;
  const trimmed = header.trim();
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;
  if (Number.isNaN(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

type Attempt =
  | { kind: 'ok'; body: unknown }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; retryAfterMs: number }
  | { kind: 'failed'; reason: FailureReason; detail: string; retryable: boolean }
  | { kind: 'aborted' };

export function createSourceClient(options: SourceClientOptions) {
  const { baseUrl, limiter, timeoutMs } = options;
  const maxRetries = options.maxRetries ?? 2;
  const maxRateLimitRetries = options.maxRateLimitRetries ?? 5;
  const backoffBaseMs = options.backoffBaseMs ?? 500;

  async function attempt(url: string, signal: AbortSignal | undefined): Promise<Attempt> {
    let response: Response;
    let text: string;
    try {
      await limiter.acquire(signal);
      // The timeout covers headers and body: the source can also stall mid-response.
      const attemptTimeout = AbortSignal.timeout(timeoutMs);
      response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, attemptTimeout]) : attemptTimeout,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) return { kind: 'aborted' };
      if (error instanceof Error && error.name === 'TimeoutError') {
        return {
          kind: 'failed',
          reason: 'timeout',
          detail: `no response in ${timeoutMs} ms`,
          retryable: true,
        };
      }
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const detail = cause instanceof Error ? cause.message : String(cause);
      return { kind: 'failed', reason: 'network', detail, retryable: true };
    }

    const { status } = response;
    if (text.length > MAX_BODY_CHARS) {
      return {
        kind: 'failed',
        reason: 'too_large',
        detail: `body over ${MAX_BODY_CHARS} chars`,
        retryable: false,
      };
    }
    if (status === 200) {
      try {
        return { kind: 'ok', body: JSON.parse(text) as unknown };
      } catch {
        return {
          kind: 'failed',
          reason: 'invalid_json',
          detail: 'HTTP 200 with a non-JSON body',
          retryable: false,
        };
      }
    }
    if (status === 404) return { kind: 'not_found' };
    if (status === 429) {
      return {
        kind: 'rate_limited',
        retryAfterMs: retryAfterMs(response.headers.get('retry-after'), Date.now()),
      };
    }
    if (status >= 500) {
      return { kind: 'failed', reason: 'server_error', detail: `HTTP ${status}`, retryable: true };
    }
    return {
      kind: 'failed',
      reason: 'unexpected_status',
      detail: `HTTP ${status}`,
      retryable: false,
    };
  }

  /** `signal` aborts the whole fetch, retries and waits included (the poller's deadline). */
  async function fetchListing(id: string, signal?: AbortSignal): Promise<FetchOutcome> {
    const url = `${baseUrl}/listings/${encodeURIComponent(id)}`;
    let attempts = 0;
    let retries = 0;
    let rateLimitRetries = 0;
    for (;;) {
      attempts++;
      const result = await attempt(url, signal);
      switch (result.kind) {
        case 'aborted':
          return { kind: 'failed', reason: 'deadline', detail: 'deadline', attempts };
        case 'ok':
          return { kind: 'ok', body: result.body, attempts };
        case 'not_found':
          return { kind: 'not_found', attempts };
        case 'rate_limited':
          // Pause everyone, not just this request: the limit is global.
          limiter.pauseUntil(Date.now() + result.retryAfterMs);
          if (rateLimitRetries++ >= maxRateLimitRetries) {
            return { kind: 'failed', reason: 'rate_limited', detail: 'HTTP 429', attempts };
          }
          break;
        case 'failed':
          if (!result.retryable || retries >= maxRetries) {
            return { kind: 'failed', reason: result.reason, detail: result.detail, attempts };
          }
          try {
            await sleep(Math.random() * backoffBaseMs * 2 ** retries, signal);
          } catch {
            return { kind: 'failed', reason: 'deadline', detail: 'deadline', attempts };
          }
          retries++;
          break;
      }
    }
  }

  return { fetchListing };
}

export type SourceClient = ReturnType<typeof createSourceClient>;
