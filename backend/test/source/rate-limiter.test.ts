import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../../src/source/rate-limiter.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

/** Starts n acquires and records the (fake) time at which each one is granted. */
function grantTimes(limiter: RateLimiter, n: number): number[] {
  const times: number[] = [];
  for (let i = 0; i < n; i++) void limiter.acquire().then(() => times.push(Date.now()));
  return times;
}

describe('RateLimiter', () => {
  it('spaces requests evenly at the configured rate, with no burst', async () => {
    const times = grantTimes(new RateLimiter({ requestsPerSecond: 4 }), 5);
    await vi.advanceTimersByTimeAsync(2000);
    expect(times).toEqual([0, 250, 500, 750, 1000]);
  });

  it('lets a request through immediately after an idle period', async () => {
    const limiter = new RateLimiter({ requestsPerSecond: 4 });
    await limiter.acquire();
    await vi.advanceTimersByTimeAsync(5000);
    const times = grantTimes(limiter, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(times).toEqual([5000]);
  });

  it('holds every caller, including ones already waiting, until a pause ends', async () => {
    const limiter = new RateLimiter({ requestsPerSecond: 4 });
    const times = grantTimes(limiter, 3); // slots at 0, 250, 500
    await vi.advanceTimersByTimeAsync(0);
    limiter.pauseUntil(Date.now() + 1000); // a 429 at t=0 with Retry-After: 1
    await vi.advanceTimersByTimeAsync(3000);
    expect(times).toEqual([0, 1000, 1250]);
  });

  it('never shortens a pause that is already longer', async () => {
    const limiter = new RateLimiter({ requestsPerSecond: 4 });
    limiter.pauseUntil(2000);
    limiter.pauseUntil(500);
    const times = grantTimes(limiter, 1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(times).toEqual([2000]);
  });

  it('gives up waiting for a slot when the caller aborts', async () => {
    const limiter = new RateLimiter({ requestsPerSecond: 1 });
    await limiter.acquire();
    const controller = new AbortController();
    const waiting = limiter.acquire(controller.signal);
    const rejected = expect(waiting).rejects.toThrow(/abort/i);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
  });

  it('rejects a non-positive rate', () => {
    expect(() => new RateLimiter({ requestsPerSecond: 0 })).toThrow();
  });
});
