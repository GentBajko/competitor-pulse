import type { Config } from '../config.ts';
import { createSourceClient, type SourceClient } from './client.ts';
import { RateLimiter } from './rate-limiter.ts';

/**
 * Share of the source's rate limit we use. The rest is headroom for retries and for clock
 * jitter, so steady polling never trips a 429.
 */
export const RATE_LIMIT_HEADROOM = 0.8;

export function createSource(config: Config['source']): SourceClient {
  const limiter = new RateLimiter({
    requestsPerSecond: config.rateLimitPerSecond * RATE_LIMIT_HEADROOM,
  });
  return createSourceClient({ baseUrl: config.baseUrl, limiter, timeoutMs: config.timeoutMs });
}
