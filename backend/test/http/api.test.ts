import {
  CompetitorList,
  NEXT_CURSOR_HEADER,
  Competitor,
  SnapshotList,
} from '@competitor-pulse/contract';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { competitors, summaries } from '../../src/db/schema.ts';
import { buildApp } from '../../src/http/app.ts';
import { normalizeListing } from '../../src/listing/normalize.ts';
import { claimDue } from '../../src/polling/claim.ts';
import { recordPoll, type PollResult } from '../../src/polling/record.ts';
import { createMigratedDatabase } from '../db.ts';

let db: Db;
let close: () => Promise<void>;
let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  const handle = await createMigratedDatabase();
  db = handle.db;
  close = () => handle.pool.end();
  app = await buildApp({
    checkDatabase: () => Promise.resolve(true),
    staticDir: null,
    api: { db, dailyCap: 2000 },
  });
});
afterAll(async () => {
  await app.close();
  await close();
});
beforeEach(async () => {
  await db.delete(competitors);
});

const post = (id: unknown) =>
  app.inject({ method: 'POST', url: '/api/competitors', payload: { id } });
const list = async () => CompetitorList.parse((await app.inject('/api/competitors')).json());

let clock = Date.now() - 3 * 86_400_000;
async function poll(id: string, r: PollResult['result'] | { price: string }, at?: number) {
  clock += 60_000;
  const fetchedAt = new Date(at ?? clock);
  let result: PollResult['result'];
  if ('price' in r) {
    const n = normalizeListing({
      title: 'Acme CRM',
      tagline: 'Simple CRM',
      price: r.price,
      description: 'Leads.',
    });
    if (n.status !== 'complete') throw new Error('fixture');
    result = { outcome: 'ok', listing: n.listing, hash: n.hash };
  } else {
    result = r;
  }
  const recorded = await recordPoll(db, {
    competitorId: id,
    fetchedAt,
    attempts: 1,
    durationMs: 1,
    result,
  });
  if (!recorded) throw new Error('competitor missing');
  return recorded;
}

describe('competitors', () => {
  it("POST creates (201), GET lists, with the brief's { id } shape plus extras", async () => {
    const res = await post('acme-crm');
    expect(res.statusCode).toBe(201);
    expect(Competitor.parse(res.json())).toMatchObject({
      id: 'acme-crm',
      sourceStatus: 'not_polled_yet',
    });
    expect(await list()).toEqual([
      {
        id: 'acme-crm',
        sourceStatus: 'not_polled_yet',
        title: null,
        lastPolledAt: null,
        lastChangeAt: null,
        changedInLast24h: false,
      },
    ]);
  });

  it('rejects an invalid id (400) and a duplicate (409)', async () => {
    expect((await post('bad id!')).statusCode).toBe(400);
    expect((await post('')).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url: '/api/competitors', payload: {} })).statusCode,
    ).toBe(400);
    await post('acme-crm');
    expect((await post('acme-crm')).statusCode).toBe(409);
  });

  it('accepts an id the source does not know, and shows it as not found at source', async () => {
    await post('nope-co');
    await poll('nope-co', { outcome: 'not_found' });
    expect((await list())[0]).toMatchObject({ id: 'nope-co', sourceStatus: 'not_found' });
  });

  it('flags competitors with a change in the last 24 hours', async () => {
    await post('acme-crm');
    await post('old-change');
    await poll('acme-crm', { price: '$39/mo' }, Date.now() - 3_600_000);
    await poll('acme-crm', { price: '$29/mo' }, Date.now() - 1_800_000);
    await poll('old-change', { price: '$39/mo' }, Date.now() - 3 * 86_400_000);
    await poll('old-change', { price: '$29/mo' }, Date.now() - 2 * 86_400_000);
    const rows = await list();
    expect(rows.find((c) => c.id === 'acme-crm')).toMatchObject({
      changedInLast24h: true,
      sourceStatus: 'listed',
      title: 'Acme CRM',
    });
    expect(rows.find((c) => c.id === 'old-change')?.changedInLast24h).toBe(false);
  });

  it('DELETE (204) stops polling but keeps the history; adding it again restores it', async () => {
    await post('acme-crm');
    await poll('acme-crm', { price: '$39/mo' });
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/competitors/acme-crm' })).statusCode,
    ).toBe(204);
    expect(await list()).toEqual([]);
    await db.update(competitors).set({ nextPollAt: sql`now() - interval '1 hour'` });
    expect(await claimDue(db, 10, 60)).toEqual([]);
    const history = await app.inject('/api/competitors/acme-crm/snapshots');
    expect(SnapshotList.parse(history.json())).toHaveLength(1);

    expect((await post('acme-crm')).statusCode).toBe(201);
    expect(await claimDue(db, 10, 60)).toEqual(['acme-crm']);
    expect(
      SnapshotList.parse((await app.inject('/api/competitors/acme-crm/snapshots')).json()),
    ).toHaveLength(1);
  });

  it('DELETE of an unknown competitor is 404', async () => {
    expect((await app.inject({ method: 'DELETE', url: '/api/competitors/nope' })).statusCode).toBe(
      404,
    );
  });
});

describe('GET /api/competitors/:id/snapshots', () => {
  it("returns every poll newest first, with the brief's fields and a reason whenever summary is null", async () => {
    await post('acme-crm');
    await poll('acme-crm', { price: '$39/mo' });
    await poll('acme-crm', { price: 'USD 39 per month' });
    await poll('acme-crm', { outcome: 'failed', detail: 'timeout' });
    await poll('acme-crm', { outcome: 'incomplete', detail: 'price:unparseable' });
    const changed = await poll('acme-crm', { price: '$29/mo' });
    await db
      .update(summaries)
      .set({ status: 'failed', attempts: 3, lastError: 'HTTP 502' })
      .where(eq(summaries.pollId, changed.pollId));

    const res = await app.inject('/api/competitors/acme-crm/snapshots');
    expect(res.statusCode).toBe(200);
    const snapshots = SnapshotList.parse(res.json());
    expect(snapshots.map((s) => [s.outcome, s.event, s.changed])).toEqual([
      ['ok', 'changed', true],
      ['incomplete', null, false],
      ['failed', null, false],
      ['ok', null, false],
      ['ok', 'baseline', false],
    ]);
    const [latest, incomplete, failed, unchanged, first] = snapshots;
    expect(latest).toMatchObject({
      title: 'Acme CRM',
      tagline: 'Simple CRM',
      price: '$29/mo',
      description: 'Leads.',
      summary: null,
      summaryStatus: 'failed',
      changes: [{ field: 'price', before: '$39/mo', after: '$29/mo' }],
    });
    expect(latest?.summaryReason).toContain('failed 3 times (last error: HTTP 502)');
    expect(incomplete).toMatchObject({ title: null, price: null, detail: 'price:unparseable' });
    expect(incomplete?.summaryReason).toContain('incomplete');
    expect(failed?.summaryReason).toContain('timeout');
    expect(unchanged?.summaryReason).toBe('No change since the previous snapshot.');
    expect(first?.summaryReason).toContain('First snapshot');
    for (const s of snapshots) expect(s.summary === null).toBe(s.summaryReason !== null);
  });

  it('shows a written summary with no reason', async () => {
    await post('acme-crm');
    await poll('acme-crm', { price: '$39/mo' });
    const changed = await poll('acme-crm', { price: '$29/mo' });
    await db
      .update(summaries)
      .set({ status: 'ready', text: 'Price cut to $29.' })
      .where(eq(summaries.pollId, changed.pollId));
    const [latest] = SnapshotList.parse(
      (await app.inject('/api/competitors/acme-crm/snapshots')).json(),
    );
    expect(latest).toMatchObject({ summary: 'Price cut to $29.', summaryReason: null });
  });

  it('pages with ?limit and the X-Next-Cursor header, keeping the body a plain array', async () => {
    await post('acme-crm');
    for (let i = 0; i < 7; i++) await poll('acme-crm', { price: '$39/mo' });
    const seen: number[] = [];
    let url = '/api/competitors/acme-crm/snapshots?limit=3';
    let pages = 0;
    for (;;) {
      const res = await app.inject(url);
      pages++;
      seen.push(...SnapshotList.parse(res.json()).map((s) => s.id));
      const next = res.headers[NEXT_CURSOR_HEADER];
      if (typeof next !== 'string') break;
      url = `/api/competitors/acme-crm/snapshots?limit=3&before=${next}`;
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect(seen).toEqual([...seen].sort((a, b) => b - a));
  });

  it('rejects a bad cursor or limit (400) and an unknown competitor (404)', async () => {
    await post('acme-crm');
    expect(
      (await app.inject('/api/competitors/acme-crm/snapshots?before=garbage')).statusCode,
    ).toBe(400);
    expect((await app.inject('/api/competitors/acme-crm/snapshots?limit=0')).statusCode).toBe(400);
    expect((await app.inject('/api/competitors/nope/snapshots')).statusCode).toBe(404);
  });
});
