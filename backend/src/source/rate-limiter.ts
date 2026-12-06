// One limiter shared by every request to the listing source: its limit is global across ids
// (docs/source-notes.md 1.9). Requests are spaced evenly, with no burst, and a 429 pauses
// everyone, including callers already waiting for a slot.

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RateLimiter {
  readonly #intervalMs: number;
  #nextSlot = 0;
  #pausedUntil = 0;

  constructor({ requestsPerSecond }: { requestsPerSecond: number }) {
    if (!(requestsPerSecond > 0)) throw new RangeError('requestsPerSecond must be > 0');
    this.#intervalMs = 1000 / requestsPerSecond;
  }

  /** Resolves when the caller may send one request. */
  async acquire(): Promise<void> {
    for (;;) {
      const now = Date.now();
      const slot = Math.max(now, this.#nextSlot, this.#pausedUntil);
      this.#nextSlot = slot + this.#intervalMs;
      if (slot > now) await sleep(slot - now);
      // A pause that started while we waited voids our slot; queue again behind it.
      if (Date.now() >= this.#pausedUntil) return;
    }
  }

  /** Stops all requests until the given time (epoch ms). Never shortens an existing pause. */
  pauseUntil(epochMs: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, epochMs);
  }
}
