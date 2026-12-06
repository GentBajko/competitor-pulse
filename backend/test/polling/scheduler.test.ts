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
      {
        outcome: 'incomplete',
        detail: 'tagline:missing,price:unparseable',
        priceText: 'Contact sales',
      },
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

  it('never polls a competitor again while its previous fetch is still running', async () => {
    // Found by the chaos run: a fetch slower than the interval (slow source, hang + retries)
    // let the competitor be claimed again mid-fetch, so two fetches could commit out of order.
    await addDue([['slow', 0]]);
    let inFlight = 0;
    let maxInFlight = 0;
    let fetches = 0;
    const fetchListing = async (): Promise<FetchOutcome> => {
      fetches++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 700));
      inFlight--;
      return {
        kind: 'ok',
        attempts: 1,
        body: { title: 'T', tagline: 't', price: '$1/mo', description: 'd' },
      };
    };
    const poller = new Poller({
      db,
      fetchListing,
      intervalSeconds: 0.2,
      idleMs: 20,
      log: silentLog,
    });
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await poller.stop();
    expect(maxInFlight).toBe(1);
    expect(fetches).toBeGreaterThanOrEqual(2);
  });

  it('releases the claims of fetches still running at shutdown, so a restart polls them at once', async () => {
    await addDue([['stuck', 0]]);
    const poller = new Poller({
      db,
      fetchListing: () => new Promise<FetchOutcome>(() => undefined), // never finishes
      intervalSeconds: 0.1,
      idleMs: 20,
      log: silentLog,
    });
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Found by the chaos run: Docker SIGKILLs a container a few seconds after SIGTERM, so
    // shutdown must release claims at once, not after waiting for slow fetches.
    const started = Date.now();
    await poller.stop();
    expect(Date.now() - started).toBeLessThan(500);
    await new Promise((resolve) => setTimeout(resolve, 150)); // now due again
    expect(await claimDue(db, 10, 60)).toEqual(['stuck']);
  });

  it('gives up on a fetch that outlives its deadline: recorded as failed, so it never outlives the claim', async () => {
    await addDue([['hung', 0]]);
    const poller = new Poller({
      db,
      fetchListing: () => new Promise<FetchOutcome>(() => undefined),
      intervalSeconds: 60,
      idleMs: 20,
      pollDeadlineMs: 200,
      log: silentLog,
    });
    poller.start();
    await new Promise((resolve) => setTimeout(resolve, 600));
    await poller.stop();
    const rows = await db.select().from(polls).where(eq(polls.competitorId, 'hung'));
    expect(rows).toMatchObject([{ outcome: 'failed', detail: 'deadline' }]);
    const [state] = await db.select().from(competitors).where(eq(competitors.id, 'hung'));
    expect(state?.claimedUntil).toBeNull();
  });

  it('the claim lease outlasts the poll deadline', async () => {
    const { CLAIM_LEASE_SECONDS, POLL_DEADLINE_MS } = await import('../../src/polling/claim.ts');
    expect(CLAIM_LEASE_SECONDS).toBeLessThanOrEqual(60);
    expect(POLL_DEADLINE_MS).toBeLessThan(CLAIM_LEASE_SECONDS * 1000);
  });

  it('a claim left behind by a crashed poller expires, so the competitor is polled again', async () => {
    await addDue([['crashed', 0]]);
    expect(await claimDue(db, 10, 0.1)).toEqual(['crashed']);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await claimDue(db, 10, 0.1)).toEqual([]); // still held by the "crashed" claim
    await db.update(competitors).set({ claimedUntil: sql`now() - interval '1 second'` });
    expect(await claimDue(db, 10, 0.1)).toEqual(['crashed']);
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
