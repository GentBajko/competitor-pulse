import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { addCompetitor } from '../../src/db/competitors.ts';
import { competitors, polls } from '../../src/db/schema.ts';
import { claimDue } from '../../src/polling/claim.ts';
import { Poller, toPollResult } from '../../src/polling/poller.ts';
import type { FetchOutcome } from '../../src/source/client.ts';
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
});

/** Adds competitors that became due `secondsAgo` seconds ago. */
async function addDue(entries: Array<[id: string, secondsAgo: number]>) {
  for (const [id, secondsAgo] of entries) {
    await addCompetitor(db, id);
    await db
      .update(competitors)
      .set({ nextPollAt: sql`now() - make_interval(secs => ${secondsAgo})` })
      .where(eq(competitors.id, id));
  }
}

const silentLog = { info: () => undefined, error: () => undefined };

describe('claimDue', () => {
  it('claims the most overdue first and pushes them an interval ahead', async () => {
    await addDue([
      ['a', 10],
      ['b', 30],
      ['c', 20],
      ['d', -60],
    ]); // d is not due yet
    expect(await claimDue(db, 2, 900)).toEqual(['b', 'c']);
    expect(await claimDue(db, 10, 900)).toEqual(['a']);
    expect(await claimDue(db, 10, 900)).toEqual([]);
    const rows = await db
      .select({
        id: competitors.id,
        inSeconds: sql<number>`extract(epoch from next_poll_at - now())`,
      })
      .from(competitors)
      .orderBy(asc(competitors.id));
    for (const row of rows.filter((r) => r.id !== 'd')) {
      expect(Number(row.inSeconds)).toBeGreaterThan(890);
    }
  });

  it('never hands the same competitor to two concurrent claimers', async () => {
    await addDue(Array.from({ length: 30 }, (_, i) => [`c${i}`, i] as [string, number]));
    const batches = await Promise.all(Array.from({ length: 8 }, () => claimDue(db, 5, 900)));
    const all = batches.flat();
    expect(all).toHaveLength(30);
    expect(new Set(all).size).toBe(30);
  });
});

describe('toPollResult', () => {
  const at = new Date();
  it.each<[FetchOutcome, unknown]>([
    [{ kind: 'not_found', attempts: 1 }, { outcome: 'not_found' }],
    [
      { kind: 'failed', reason: 'timeout', detail: 'no response', attempts: 3 },
      { outcome: 'failed', detail: 'timeout' },
    ],
    [
      { kind: 'failed', reason: 'server_error', detail: 'HTTP 502', attempts: 3 },
      { outcome: 'failed', detail: 'HTTP 502' },
    ],
    [
      { kind: 'ok', body: ['not', 'an', 'object'], attempts: 1 },
      { outcome: 'failed', detail: 'invalid_body' },
    ],
    [
      {
        kind: 'ok',
        body: { title: 'T', tagline: '', price: 'Contact sales', description: 'D' },
        attempts: 1,
      },
      { outcome: 'incomplete', detail: 'tagline:missing,price:unparseable' },
    ],
  ])('maps %j', (outcome, expected) => {
    expect(toPollResult('x', outcome, at, 5).result).toEqual(expected);
  });
});

describe('Poller', () => {
  it('polls every due competitor, records each poll, and re-polls after the interval', async () => {
    await addDue([
      ['acme', 0],
      ['ferry', 0],
    ]);
    const prices: Record<string, string[]> = {
      acme: ['$39/mo', '$39/mo', '$29/mo'],
      ferry: ['$49/mo'],
    };
    const fetchListing = (id: string): Promise<FetchOutcome> => {
      const queue = prices[id] ?? [];
      const price = queue.length > 1 ? queue.shift() : queue[0];
      if (!price) return Promise.resolve({ kind: 'not_found', attempts: 1 });
      return Promise.resolve({
        kind: 'ok',
        attempts: 1,
        body: { title: id, tagline: 't', price, description: 'd' },
      });
    };
    const poller = new Poller({
      db,
      fetchListing,
      intervalSeconds: 0.3,
      idleMs: 50,
      log: silentLog,
    });
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await poller.stop();

    const rows = await db
      .select({ id: polls.competitorId, event: polls.event })
      .from(polls)
      .orderBy(asc(polls.fetchedAt), asc(polls.id));
    const acme = rows.filter((r) => r.id === 'acme').map((r) => r.event);
    const ferry = rows.filter((r) => r.id === 'ferry').map((r) => r.event);
    expect(acme.slice(0, 3)).toEqual(['baseline', null, 'changed']);
    expect(ferry[0]).toBe('baseline');
    // Interval 0.3 s over 1.5 s: several polls each, and never two at once for one competitor.
    expect(acme.length).toBeGreaterThanOrEqual(3);
    expect(acme.length).toBeLessThanOrEqual(6);
  });

  it('survives a fetch that throws, records nothing for it, and stop() returns', async () => {
    const poller = new Poller({
      db,
      fetchListing: () => Promise.reject(new Error('boom')),
      intervalSeconds: 60,
      idleMs: 20,
      log: silentLog,
    });
    await addDue([['x', 0]]);
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(poller.stop()).resolves.toBeUndefined();
    expect(await db.select().from(polls).where(eq(polls.competitorId, 'x'))).toEqual([]);
  });
});
