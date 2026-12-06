// Writes LLM summaries for changes that polls have already saved. Nothing here can lose or
// delay a poll: the worst outcome is a change without a summary, with the reason recorded.
import { alias } from 'drizzle-orm/pg-core';
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { listingVersions, polls, summaries } from '../db/schema.ts';
import { diffListings } from './diff.ts';
import type { LlmResult } from './llm-client.ts';
import { buildPrompt, type SummaryPrompt } from './prompt.ts';
import { reserveLlmCall } from './usage.ts';

/** Calls per change, retries included. Garbage answers are never retried. */
export const SUMMARY_MAX_ATTEMPTS = 3;
/** A claimed job is retried after this if its worker died mid-call (above any LLM timeout). */
const LEASE_SECONDS = 120;
const retryDelaySeconds = (attempt: number): number => 10 * 4 ** (attempt - 1); // 10 s, 40 s

type Logger = {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
};

export type SummaryWorkerDeps = {
  db: Db;
  summarize: (prompt: SummaryPrompt, signal?: AbortSignal) => Promise<LlmResult>;
  dailyCap: number;
  log: Logger;
  concurrency?: number;
  idleMs?: number;
};

async function claimPending(db: Db, limit: number) {
  // Jobs whose attempts were all used up by workers that died mid-call (lease expired, no
  // outcome saved) are given up here, never claimed again: the attempt limit holds even then.
  await db.execute(sql`
    update summaries
    set status = 'failed',
        last_error = coalesce(last_error || '; ', '') || 'last attempt was interrupted',
        updated_at = now()
    where status = 'pending' and attempts >= ${SUMMARY_MAX_ATTEMPTS} and next_attempt_at <= now()
  `);
  const result = await db.execute<{ poll_id: number; attempts: number }>(sql`
    with due as (
      select poll_id from summaries
      where status = 'pending' and next_attempt_at <= now() and attempts < ${SUMMARY_MAX_ATTEMPTS}
      order by next_attempt_at
      limit ${limit}
      for update skip locked
    )
    update summaries s
    set attempts = s.attempts + 1,
        next_attempt_at = now() + make_interval(secs => ${LEASE_SECONDS}),
        updated_at = now()
    from due where s.poll_id = due.poll_id
    returning s.poll_id, s.attempts
  `);
  return result.rows.map((r) => ({ pollId: Number(r.poll_id), attempt: Number(r.attempts) }));
}

const before = alias(listingVersions, 'before');
const after = alias(listingVersions, 'after');
async function loadChange(db: Db, pollId: number) {
  const [row] = await db
    .select({
      competitorId: polls.competitorId,
      before: {
        title: before.title,
        tagline: before.tagline,
        priceText: before.priceText,
        price: before.price,
        description: before.description,
      },
      after: {
        title: after.title,
        tagline: after.tagline,
        priceText: after.priceText,
        price: after.price,
        description: after.description,
      },
    })
    .from(polls)
    .innerJoin(before, eq(before.id, polls.previousVersionId))
    .innerJoin(after, eq(after.id, polls.versionId))
    .where(eq(polls.id, pollId));
  return row;
}

type Outcome =
  | { status: 'ready'; text: string }
  | { status: 'pending'; lastError: string; retryInSeconds: number }
  | { status: 'failed' | 'unusable' | 'cap_reached'; lastError: string | null };

async function save(db: Db, pollId: number, outcome: Outcome): Promise<void> {
  await db
    .update(summaries)
    .set({
      status: outcome.status,
      text: outcome.status === 'ready' ? outcome.text : null,
      // A cap hit after failed attempts keeps the last error, so it stays explainable.
      lastError:
        outcome.status === 'ready'
          ? null
          : outcome.status === 'cap_reached'
            ? sql`${summaries.lastError}`
            : outcome.lastError,
      nextAttemptAt:
        outcome.status === 'pending'
          ? sql`now() + make_interval(secs => ${outcome.retryInSeconds})`
          : sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(eq(summaries.pollId, pollId));
}

async function summarizeOne(
  deps: SummaryWorkerDeps,
  pollId: number,
  attempt: number,
  signal: AbortSignal | undefined,
): Promise<Outcome> {
  const change = await loadChange(deps.db, pollId);
  if (!change) return { status: 'failed', lastError: 'listing versions missing' };
  const changes = diffListings(change.before, change.after);
  if (changes.length === 0) return { status: 'unusable', lastError: 'no visible difference' };

  // Counted per call, retries included. Once today's cap is used up the change goes without a
  // summary for good: we don't backfill tomorrow.
  if (!(await reserveLlmCall(deps.db, deps.dailyCap))) {
    return { status: 'cap_reached', lastError: null };
  }
  const result = await deps.summarize(
    buildPrompt({ competitorId: change.competitorId, title: change.after.title, changes }),
    signal,
  );
  switch (result.kind) {
    case 'ok':
      return { status: 'ready', text: result.text };
    case 'unusable':
      return { status: 'unusable', lastError: result.detail };
    case 'error':
      return result.retryable && attempt < SUMMARY_MAX_ATTEMPTS
        ? {
            status: 'pending',
            lastError: result.detail,
            retryInSeconds: retryDelaySeconds(attempt),
          }
        : { status: 'failed', lastError: result.detail };
  }
}

/** One pass: claims due summaries and processes them. Returns how many it processed. */
export async function runSummaryPass(
  deps: SummaryWorkerDeps,
  signal?: AbortSignal,
): Promise<number> {
  const jobs = await claimPending(deps.db, deps.concurrency ?? 4);
  await Promise.all(
    jobs.map(async ({ pollId, attempt }) => {
      try {
        const outcome = await summarizeOne(deps, pollId, attempt, signal);
        await save(deps.db, pollId, outcome);
        deps.log.info({ pollId, attempt, status: outcome.status }, 'summary attempt');
      } catch (error) {
        // Left pending; the lease expires and it is retried (still bounded by attempts).
        deps.log.error({ err: error, pollId }, 'summary attempt crashed');
      }
    }),
  );
  return jobs.length;
}

export class SummaryWorker {
  readonly #deps: SummaryWorkerDeps;
  #running = false;
  #loop: Promise<void> | undefined;
  #wake: (() => void) | undefined;
  /** Aborts LLM calls in flight at shutdown; they're saved as retryable and picked up again. */
  readonly #shutdown = new AbortController();

  constructor(deps: SummaryWorkerDeps) {
    this.#deps = deps;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#shutdown.abort();
    this.#wake?.();
    await this.#loop;
  }

  async #run(): Promise<void> {
    while (this.#running) {
      let processed = 0;
      try {
        processed = await runSummaryPass(this.#deps, this.#shutdown.signal);
      } catch (error) {
        this.#deps.log.error({ err: error }, 'summary pass failed');
      }
      if (processed === 0 && this.#running) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#deps.idleMs ?? 1000);
          this.#wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    }
  }
}
