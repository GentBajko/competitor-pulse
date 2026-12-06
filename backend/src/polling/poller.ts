// The polling loop: claims due competitors from the database and keeps up to `concurrency`
// fetches in flight. The shared RateLimiter inside the source client does the pacing; this loop
// only makes sure there is always work queued for it.
import type { Db } from '../db/client.ts';
import { LISTING_FIELDS, normalizeListing } from '../listing/normalize.ts';
import type { FetchOutcome } from '../source/client.ts';
import { claimDue } from './claim.ts';
import { recordPoll, type PollResult, type RecordedPoll } from './record.ts';

type Logger = {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

export type PollerOptions = {
  db: Db;
  fetchListing: (id: string) => Promise<FetchOutcome>;
  intervalSeconds: number;
  /** Max fetches in flight. Also the most polls a crash can lose (they're re-polled next interval). */
  concurrency?: number;
  /** How long to wait before looking again when nothing is due. */
  idleMs?: number;
  log: Logger;
  onRecorded?: (poll: RecordedPoll & { competitorId: string }) => void;
};

export function toPollResult(
  competitorId: string,
  outcome: FetchOutcome,
  fetchedAt: Date,
  durationMs: number,
): PollResult {
  const base = { competitorId, fetchedAt, durationMs, attempts: outcome.attempts };
  if (outcome.kind === 'not_found') return { ...base, result: { outcome: 'not_found' } };
  if (outcome.kind === 'failed') {
    const detail = outcome.reason === 'server_error' ? outcome.detail : outcome.reason;
    return { ...base, result: { outcome: 'failed', detail } };
  }
  const normalized = normalizeListing(outcome.body);
  switch (normalized.status) {
    case 'complete':
      return {
        ...base,
        result: { outcome: 'ok', listing: normalized.listing, hash: normalized.hash },
      };
    case 'incomplete': {
      // Keep the field order stable: "price:unparseable,description:missing".
      const problems = normalized.problems
        .toSorted((a, b) => LISTING_FIELDS.indexOf(a.field) - LISTING_FIELDS.indexOf(b.field))
        .map((p) => `${p.field}:${p.problem}`)
        .join(',');
      return { ...base, result: { outcome: 'incomplete', detail: problems } };
    }
    case 'invalid':
      return { ...base, result: { outcome: 'failed', detail: 'invalid_body' } };
  }
}

export class Poller {
  readonly #opts: Required<Omit<PollerOptions, 'onRecorded'>> & Pick<PollerOptions, 'onRecorded'>;
  readonly #inFlight = new Set<Promise<void>>();
  #running = false;
  #loop: Promise<void> | undefined;
  #wake: (() => void) | undefined;

  constructor(options: PollerOptions) {
    this.#opts = { concurrency: 16, idleMs: 1000, ...options };
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = this.#run();
  }

  /** Stops claiming new work and waits up to graceMs for in-flight polls to be saved. */
  async stop(graceMs = 5000): Promise<void> {
    this.#running = false;
    this.#wake?.();
    await this.#loop;
    await Promise.race([
      Promise.allSettled([...this.#inFlight]),
      new Promise((resolve) => setTimeout(resolve, graceMs)),
    ]);
  }

  async #run(): Promise<void> {
    const { db, concurrency, intervalSeconds, idleMs, log } = this.#opts;
    while (this.#running) {
      const free = concurrency - this.#inFlight.size;
      let claimed: string[] = [];
      if (free > 0) {
        try {
          claimed = await claimDue(db, free, intervalSeconds);
        } catch (error) {
          log.error({ err: error }, 'claiming due competitors failed');
        }
        for (const id of claimed) this.#track(this.#pollOne(id));
      }
      // If we filled every free slot there may be more due work: claim again as soon as a
      // slot frees up. Otherwise nothing is due right now: look again after idleMs.
      if (!this.#running) break;
      await this.#sleep(claimed.length > 0 && claimed.length === free ? undefined : idleMs);
    }
  }

  #track(poll: Promise<void>): void {
    this.#inFlight.add(poll);
    void poll.finally(() => {
      this.#inFlight.delete(poll);
      this.#wake?.();
    });
  }

  /** Resolves after ms (or, with no ms, on the next wake-up) or as soon as a poll finishes. */
  #sleep(ms: number | undefined): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        clearTimeout(timer);
        this.#wake = undefined;
        resolve();
      };
      if (ms !== undefined) timer = setTimeout(done, ms);
      this.#wake = done;
    });
  }

  async #pollOne(competitorId: string): Promise<void> {
    const { db, fetchListing, log, onRecorded } = this.#opts;
    const started = performance.now();
    try {
      const outcome = await fetchListing(competitorId);
      const result = toPollResult(
        competitorId,
        outcome,
        new Date(),
        Math.round(performance.now() - started),
      );
      const recorded = await recordPoll(db, result);
      if (recorded?.event) {
        log.info({ competitorId, event: recorded.event, pollId: recorded.pollId }, 'listing event');
      }
      if (recorded) onRecorded?.({ ...recorded, competitorId });
    } catch (error) {
      // Lost poll: logged, and the competitor is polled again next interval.
      log.error({ err: error, competitorId }, 'poll failed to save');
    }
  }
}
