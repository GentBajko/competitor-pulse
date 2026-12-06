// One limiter shared by every request to the listing source: its limit is global across ids
// (docs/source-notes.md 1.9). Requests are spaced evenly, with no burst, and a 429 pauses
// everyone, including callers already waiting for a slot.

/** Sleeps ms, or rejects with the signal's reason as soon as it aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class RateLimiter {
  readonly #intervalMs: number;
  #nextSlot = 0;
  #pausedUntil = 0;

  constructor({ requestsPerSecond }: { requestsPerSecond: number }) {
    if (!(requestsPerSecond > 0)) throw new RangeError('requestsPerSecond must be > 0');
    this.#intervalMs = 1000 / requestsPerSecond;
  }

  /** Resolves when the caller may send one request; rejects if `signal` aborts first. */
  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      const slot = Math.max(now, this.#nextSlot, this.#pausedUntil);
      this.#nextSlot = slot + this.#intervalMs;
      if (slot > now) await sleep(slot - now, signal);
      // A pause that started while we waited voids our slot; queue again behind it.
      if (Date.now() >= this.#pausedUntil) return;
    }
  }

  /** Stops all requests until the given time (epoch ms). Never shortens an existing pause. */
  pauseUntil(epochMs: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, epochMs);
  }
}
