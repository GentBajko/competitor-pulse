import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { addCompetitor } from '../../src/db/competitors.ts';
import { competitors, llmUsage, polls, summaries } from '../../src/db/schema.ts';
import { normalizeListing } from '../../src/listing/normalize.ts';
import { recordPoll, TEMPLATE_REMOVED } from '../../src/polling/record.ts';
import type { LlmResult } from '../../src/summaries/llm-client.ts';
import type { SummaryPrompt } from '../../src/summaries/prompt.ts';
import { llmCallsOn, reserveLlmCall } from '../../src/summaries/usage.ts';
import { runSummaryPass, SummaryWorker } from '../../src/summaries/worker.ts';
import { createMigratedDatabase } from '../db.ts';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  const handle = await createMigratedDatabase();
  db = handle.db;
  close = () => handle.pool.end();
});
afterAll(() => close());
beforeEach(async () => {
  await db.delete(competitors);
  await db.delete(llmUsage);
});

const silentLog = { info: () => undefined, error: () => undefined };
let clock = Date.UTC(2026, 11, 6, 12);

async function poll(id: string, price: string | null) {
  clock += 60_000;
  const base = { competitorId: id, fetchedAt: new Date(clock), attempts: 1, durationMs: 1 };
  if (price === null) return recordPoll(db, { ...base, result: { outcome: 'not_found' } });
  const n = normalizeListing({ title: 'Acme CRM', tagline: 't', price, description: 'd' });
  if (n.status !== 'complete') throw new Error('fixture');
  return recordPoll(db, { ...base, result: { outcome: 'ok', listing: n.listing, hash: n.hash } });
}

/** A competitor with one saved price change ($39 → $29) waiting for its summary. */
async function pendingChange(id = 'acme'): Promise<number> {
  await addCompetitor(db, id);
  await poll(id, '$39/mo');
  const changed = await poll(id, '$29/mo');
  if (!changed) throw new Error('fixture');
  return changed.pollId;
}

function fakeLlm(...results: LlmResult[]) {
  const prompts: SummaryPrompt[] = [];
  return {
    prompts,
    summarize: (prompt: SummaryPrompt) => {
      prompts.push(prompt);
      return Promise.resolve(
        results.length > 1 ? (results.shift() as LlmResult) : (results[0] as LlmResult),
      );
    },
  };
}

const summaryOf = async (pollId: number) =>
  (await db.select().from(summaries).where(eq(summaries.pollId, pollId)))[0];
/** Makes retries due now instead of after their backoff. */
const skipBackoff = () => db.update(summaries).set({ nextAttemptAt: sql`now()` });

describe('summaries', () => {
  it('a change is saved with a pending summary before any LLM call happens', async () => {
    const pollId = await pendingChange();
    expect(await summaryOf(pollId)).toMatchObject({ status: 'pending', attempts: 0, text: null });
    expect(await db.select().from(polls).where(eq(polls.id, pollId))).toHaveLength(1);
  });

  it('writes the summary from the diff only', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'ok', text: 'Acme cut its price from $39 to $29 a month.' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
    expect(await summaryOf(pollId)).toMatchObject({
      status: 'ready',
      source: 'llm',
      text: 'Acme cut its price from $39 to $29 a month.',
      attempts: 1,
    });
    expect(llm.prompts[0]?.messages.at(-1)?.content).toMatch(
      /^Price changed from "\$39\/mo" to "\$29\/mo"\./,
    );
  });

  it('retries failures up to 3 calls, each counted against the cap, then gives up', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'error', retryable: true, detail: 'HTTP 502' });
    for (let i = 0; i < 4; i++) {
      await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
      await skipBackoff();
    }
    expect(llm.prompts).toHaveLength(3);
    expect(await llmCallsOn(db)).toBe(3);
    expect(await summaryOf(pollId)).toMatchObject({
      status: 'failed',
      attempts: 3,
      lastError: 'HTTP 502',
    });
  });

  it('backs off between retries', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'error', retryable: true, detail: 'timeout' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
    expect(llm.prompts).toHaveLength(1);
    expect(await summaryOf(pollId)).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'timeout',
    });
  });

  it('does not retry an error retrying cannot fix', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'error', retryable: false, detail: 'HTTP 401' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
    expect(await summaryOf(pollId)).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('does not retry a garbage answer', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'unusable', detail: 'empty answer' });
    for (let i = 0; i < 3; i++) {
      await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
      await skipBackoff();
    }
    expect(llm.prompts).toHaveLength(1);
    expect(await summaryOf(pollId)).toMatchObject({
      status: 'unusable',
      lastError: 'empty answer',
    });
  });

  it('when the cap is used up, the change gets no summary and is never retried', async () => {
    const pollId = await pendingChange();
    await reserveLlmCall(db, 2);
    await reserveLlmCall(db, 2);
    const llm = fakeLlm({ kind: 'ok', text: 'Never written.' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 2, log: silentLog });
    await skipBackoff();
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 2, log: silentLog });
    expect(llm.prompts).toHaveLength(0);
    expect(await summaryOf(pollId)).toMatchObject({ status: 'cap_reached', text: null });
  });

  it('a cap hit in the middle of retries keeps the earlier error', async () => {
    const pollId = await pendingChange();
    const llm = fakeLlm({ kind: 'error', retryable: true, detail: 'HTTP 503' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 1, log: silentLog });
    await skipBackoff();
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 1, log: silentLog });
    expect(await summaryOf(pollId)).toMatchObject({ status: 'cap_reached', lastError: 'HTTP 503' });
  });

  it('a job whose attempts ran out while its worker crashed is failed, not called again (review finding)', async () => {
    const pollId = await pendingChange();
    // As left by three claims whose workers died mid-call: attempts used, lease expired.
    await db.update(summaries).set({ attempts: 3, nextAttemptAt: sql`now()` });
    const llm = fakeLlm({ kind: 'ok', text: 'too late' });
    await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog });
    expect(llm.prompts).toHaveLength(0);
    expect(await summaryOf(pollId)).toMatchObject({ status: 'failed', attempts: 3 });
    expect((await summaryOf(pollId))?.lastError).toContain('interrupted');
  });

  it('stop() aborts an LLM call in flight instead of waiting for it (review finding)', async () => {
    const pollId = await pendingChange();
    const worker = new SummaryWorker({
      db,
      dailyCap: 10,
      log: silentLog,
      idleMs: 20,
      summarize: (_prompt, signal) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () =>
            resolve({ kind: 'error', retryable: true, detail: 'interrupted by shutdown' }),
          );
        }),
    });
    worker.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(500);
    expect(await summaryOf(pollId)).toMatchObject({
      status: 'pending',
      lastError: 'interrupted by shutdown',
    });
  });

  it('removed and returned get fixed text with no LLM call', async () => {
    await addCompetitor(db, 'ferry');
    await poll('ferry', '$49/mo');
    await poll('ferry', null);
    const removed = await poll('ferry', null);
    const returned = await poll('ferry', '$49/mo');
    expect(await summaryOf(removed?.pollId ?? -1)).toMatchObject({
      status: 'ready',
      source: 'template',
      text: TEMPLATE_REMOVED,
    });
    expect(await summaryOf(returned?.pollId ?? -1)).toMatchObject({
      status: 'ready',
      source: 'template',
    });
    const llm = fakeLlm({ kind: 'ok', text: 'x' });
    expect(
      await runSummaryPass({ db, summarize: llm.summarize, dailyCap: 10, log: silentLog }),
    ).toBe(0);
  });
});

describe('reserveLlmCall', () => {
  it('never lets concurrent callers past the cap', async () => {
    const granted = await Promise.all(Array.from({ length: 25 }, () => reserveLlmCall(db, 7)));
    expect(granted.filter(Boolean)).toHaveLength(7);
    expect(await llmCallsOn(db)).toBe(7);
  });

  it('starts a fresh budget each UTC day', async () => {
    const day1 = new Date('2026-12-06T23:59:00Z');
    const day2 = new Date('2026-12-07T00:01:00Z');
    expect(await reserveLlmCall(db, 1, day1)).toBe(true);
    expect(await reserveLlmCall(db, 1, day1)).toBe(false);
    expect(await reserveLlmCall(db, 1, day2)).toBe(true);
  });

  it('a cap of 0 turns summaries off', async () => {
    expect(await reserveLlmCall(db, 0)).toBe(false);
  });
});
