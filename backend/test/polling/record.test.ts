import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { addCompetitor } from '../../src/db/competitors.ts';
import { competitors, listingVersions, polls, summaries } from '../../src/db/schema.ts';
import { normalizeListing } from '../../src/listing/normalize.ts';
import { recordPoll, type PollResult } from '../../src/polling/record.ts';
import { createMigratedDatabase } from '../db.ts';

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  const handle = await createMigratedDatabase();
  db = handle.db;
  close = () => handle.pool.end();
});
afterAll(() => close());

const body = (price: string) => ({
  title: 'Acme CRM',
  tagline: 'Simple CRM for small teams',
  price,
  description: 'Track leads & deals in one place.',
});

let clock = Date.UTC(2026, 11, 6, 12);
function result(competitorId: string, r: PollResult['result']): PollResult {
  clock += 60_000;
  return { competitorId, fetchedAt: new Date(clock), attempts: 1, durationMs: 120, result: r };
}
function ok(competitorId: string, price: string): PollResult {
  const n = normalizeListing(body(price));
  if (n.status !== 'complete') throw new Error('fixture should be complete');
  return result(competitorId, { outcome: 'ok', listing: n.listing, hash: n.hash });
}
const notFound = (id: string) => result(id, { outcome: 'not_found' });

async function timeline(competitorId: string) {
  return db
    .select({
      event: polls.event,
      outcome: polls.outcome,
      changed: polls.changed,
      detail: polls.detail,
      versionId: polls.versionId,
      previousVersionId: polls.previousVersionId,
    })
    .from(polls)
    .where(eq(polls.competitorId, competitorId))
    .orderBy(polls.fetchedAt);
}

describe('recordPoll', () => {
  it('stores every poll but each distinct version only once', async () => {
    await addCompetitor(db, 'acme');
    for (const p of [
      ok('acme', '$39/mo'),
      ok('acme', 'USD 39 per month'), // same version, different format
      ok('acme', '$29/mo'),
      ok('acme', '$39.00/mo'), // back to the first version
    ]) {
      await recordPoll(db, p);
    }
    const rows = await timeline('acme');
    expect(rows.map((r) => r.event)).toEqual(['baseline', null, 'changed', 'changed']);
    expect(rows.map((r) => r.changed)).toEqual([false, false, true, true]);
    const versions = await db
      .select()
      .from(listingVersions)
      .where(eq(listingVersions.competitorId, 'acme'));
    expect(versions).toHaveLength(2);
    const [first, , second, third] = rows;
    expect(third?.versionId).toBe(first?.versionId);
    expect(third?.previousVersionId).toBe(second?.versionId);
  });

  it('records incomplete and failed polls with their detail, without comparing them', async () => {
    await addCompetitor(db, 'orbit');
    await recordPoll(db, ok('orbit', '€8/seat/mo'));
    await recordPoll(db, result('orbit', { outcome: 'incomplete', detail: 'price:unparseable' }));
    await recordPoll(db, result('orbit', { outcome: 'failed', detail: 'timeout' }));
    await recordPoll(db, ok('orbit', '€8/seat/mo'));
    expect(await timeline('orbit')).toMatchObject([
      { event: 'baseline', outcome: 'ok' },
      { event: null, outcome: 'incomplete', detail: 'price:unparseable', versionId: null },
      { event: null, outcome: 'failed', detail: 'timeout', versionId: null },
      { event: null, outcome: 'ok', changed: false },
    ]);
  });

  it('marks removal after two not-found polls and return when it comes back', async () => {
    await addCompetitor(db, 'ferry');
    await recordPoll(db, ok('ferry', '$49/mo'));
    await recordPoll(db, notFound('ferry'));
    await recordPoll(db, notFound('ferry'));
    await recordPoll(db, notFound('ferry'));
    await recordPoll(db, ok('ferry', '$49/mo'));
    const rows = await timeline('ferry');
    expect(rows.map((r) => [r.outcome, r.event, r.changed])).toEqual([
      ['ok', 'baseline', false],
      ['not_found', null, false],
      ['not_found', 'removed', true],
      ['not_found', null, false],
      ['ok', 'returned', true],
    ]);
    expect(rows[4]?.previousVersionId).toBe(rows[0]?.versionId);
    const [state] = await db.select().from(competitors).where(eq(competitors.id, 'ferry'));
    expect(state).toMatchObject({ availability: 'listed', consecutiveNotFound: 0 });
  });

  it('reports a price that stays unreadable for 3 polls, and its recovery (review finding)', async () => {
    await addCompetitor(db, 'sales');
    await recordPoll(db, ok('sales', '$39/mo'));
    const unreadable = () =>
      result('sales', {
        outcome: 'incomplete',
        detail: 'price:unparseable',
        priceText: 'Contact sales',
      });
    const third = [
      await recordPoll(db, unreadable()),
      await recordPoll(db, unreadable()),
      await recordPoll(db, unreadable()),
    ][2];
    expect(third?.event).toBe('changed');
    const [summary] = await db
      .select()
      .from(summaries)
      .where(eq(summaries.pollId, third?.pollId ?? -1));
    expect(summary).toMatchObject({ status: 'ready', source: 'template' });
    expect(summary?.text).toContain('Contact sales');
    expect(summary?.text).toContain('$39/mo');

    expect((await recordPoll(db, unreadable()))?.event).toBeNull();
    const back = await recordPoll(db, ok('sales', '$39/mo'));
    expect(back?.event).toBe('changed');
    const [backSummary] = await db
      .select()
      .from(summaries)
      .where(eq(summaries.pollId, back?.pollId ?? -1));
    expect(backSummary).toMatchObject({ status: 'ready', source: 'template' });
    expect(backSummary?.text).toContain('complete again');
  });

  it('a return with no earlier good version gets fixed text, not a doomed LLM job (review finding)', async () => {
    await addCompetitor(db, 'flaky');
    await recordPoll(db, result('flaky', { outcome: 'incomplete', detail: 'title:missing' }));
    await recordPoll(db, notFound('flaky'));
    await recordPoll(db, notFound('flaky'));
    const back = await recordPoll(db, ok('flaky', '$5/mo'));
    expect(back?.event).toBe('returned');
    const [summary] = await db
      .select()
      .from(summaries)
      .where(eq(summaries.pollId, back?.pollId ?? -1));
    expect(summary).toMatchObject({ status: 'ready', source: 'template' });
  });

  it('drops the result if the competitor was deleted while it was being fetched', async () => {
    await addCompetitor(db, 'gone');
    await db.delete(competitors).where(eq(competitors.id, 'gone'));
    await expect(recordPoll(db, ok('gone', '$1/mo'))).resolves.toBeNull();
  });
});
