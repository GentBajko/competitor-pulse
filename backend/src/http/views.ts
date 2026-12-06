// Read models for the API: competitors for the list view, snapshots for the timeline.
import type { Competitor, Snapshot, SourceStatus } from '@competitor-pulse/contract';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Db } from '../db/client.ts';
import { competitors, listingVersions, polls, summaries } from '../db/schema.ts';
import { formatPrice } from '../listing/price.ts';
import { diffListings } from '../summaries/diff.ts';
import { explainMissingSummary } from '../summaries/explain.ts';

const DAY_MS = 86_400_000;
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

// --- competitors --------------------------------------------------------------------------

function sourceStatus(row: {
  availability: 'unknown' | 'listed' | 'removed';
  consecutiveNotFound: number;
}): SourceStatus {
  if (row.availability === 'listed') return 'listed';
  if (row.availability === 'removed') return 'removed';
  return row.consecutiveNotFound > 0 ? 'not_found' : 'not_polled_yet';
}

const baseline = alias(listingVersions, 'baseline');

/** Tracked (not removed) competitors; pass an id to get just that one. */
export async function listCompetitors(db: Db, id?: string): Promise<Competitor[]> {
  const rows = await db
    .select({
      id: competitors.id,
      availability: competitors.availability,
      consecutiveNotFound: competitors.consecutiveNotFound,
      lastPolledAt: competitors.lastPolledAt,
      lastChangeAt: competitors.lastChangeAt,
      title: baseline.title,
    })
    .from(competitors)
    .leftJoin(baseline, eq(baseline.id, competitors.baselineVersionId))
    .where(
      and(isNull(competitors.deletedAt), id === undefined ? undefined : eq(competitors.id, id)),
    )
    .orderBy(asc(competitors.createdAt), asc(competitors.id));
  const now = Date.now();
  return rows.map((row) => ({
    id: row.id,
    sourceStatus: sourceStatus(row),
    title: row.title,
    lastPolledAt: iso(row.lastPolledAt),
    lastChangeAt: iso(row.lastChangeAt),
    changedInLast24h: row.lastChangeAt !== null && now - row.lastChangeAt.getTime() < DAY_MS,
  }));
}

// --- snapshots ----------------------------------------------------------------------------

/** Keyset cursor over (fetched_at, id), newest first. Opaque to clients. */
const Cursor = z.object({ t: z.iso.datetime(), id: z.number().int() });
export type Cursor = z.infer<typeof Cursor>;

export const encodeCursor = (c: Cursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

export function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed = Cursor.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const current = alias(listingVersions, 'current');
const previous = alias(listingVersions, 'previous');
function formatDetail(detail: string | null): string {
  // "price:unparseable,description:missing" -> "price unparseable, description missing"
  return (detail ?? 'unknown reason')
    .replaceAll(':', ' ')
    .replaceAll('_', ' ')
    .replaceAll(',', ', ');
}

export async function competitorExists(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .select({ id: competitors.id })
    .from(competitors)
    .where(eq(competitors.id, id));
  return rows.length > 0;
}

export async function listSnapshots(
  db: Db,
  competitorId: string,
  options: { limit: number; before: Cursor | null; dailyCap: number },
): Promise<{ snapshots: Snapshot[]; next: Cursor | null }> {
  const rows = await db
    .select({
      id: polls.id,
      fetchedAt: polls.fetchedAt,
      outcome: polls.outcome,
      event: polls.event,
      changed: polls.changed,
      detail: polls.detail,
      current: {
        title: current.title,
        tagline: current.tagline,
        priceText: current.priceText,
        price: current.price,
        description: current.description,
      },
      previous: {
        title: previous.title,
        tagline: previous.tagline,
        priceText: previous.priceText,
        price: previous.price,
        description: previous.description,
      },
      summary: {
        status: summaries.status,
        text: summaries.text,
        attempts: summaries.attempts,
        lastError: summaries.lastError,
      },
    })
    .from(polls)
    .leftJoin(current, eq(current.id, polls.versionId))
    .leftJoin(previous, eq(previous.id, polls.previousVersionId))
    .leftJoin(summaries, eq(summaries.pollId, polls.id))
    .where(
      and(
        eq(polls.competitorId, competitorId),
        options.before
          ? // Spelled out (not a row comparison) so Postgres uses polls_timeline_idx for both keys.
            sql`(${polls.fetchedAt} < ${new Date(options.before.t)} or (${polls.fetchedAt} = ${new Date(options.before.t)} and ${polls.id} < ${options.before.id}))`
          : undefined,
      ),
    )
    .orderBy(desc(polls.fetchedAt), desc(polls.id))
    .limit(options.limit + 1);

  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  const next =
    rows.length > options.limit && last ? { t: last.fetchedAt.toISOString(), id: last.id } : null;

  const snapshots = page.map((row): Snapshot => {
    const listing = row.outcome === 'ok' ? row.current : null;
    const summary = row.summary?.status === 'ready' ? row.summary.text : null;
    const changes =
      (row.event === 'changed' || row.event === 'returned') && row.current && row.previous
        ? diffListings(row.previous, row.current)
        : null;
    return {
      fetchedAt: row.fetchedAt.toISOString(),
      title: listing?.title ?? null,
      tagline: listing?.tagline ?? null,
      price: listing ? formatPrice(listing.price) : null,
      description: listing?.description ?? null,
      changed: row.changed,
      summary,
      id: row.id,
      outcome: row.outcome,
      event: row.event,
      summaryReason: summary !== null ? null : summaryReason(row, options.dailyCap),
      summaryStatus: row.summary?.status ?? null,
      changes,
      detail: row.detail,
    };
  });
  return { snapshots, next };
}

/** One sentence saying why a snapshot has no summary. */
function summaryReason(
  row: {
    outcome: 'ok' | 'incomplete' | 'not_found' | 'failed';
    event: 'baseline' | 'changed' | 'removed' | 'returned' | null;
    detail: string | null;
    summary: {
      status: 'pending' | 'ready' | 'failed' | 'unusable' | 'cap_reached';
      attempts: number;
      lastError: string | null;
    } | null;
  },
  dailyCap: number,
): string {
  if (row.summary) {
    return (
      explainMissingSummary(row.summary, dailyCap) ?? 'No summary was written for this change.'
    );
  }
  switch (row.outcome) {
    case 'ok':
      return row.event === 'baseline'
        ? 'First snapshot: there is nothing to compare it with yet.'
        : 'No change since the previous snapshot.';
    case 'incomplete':
      return `The source returned an incomplete listing (${formatDetail(row.detail)}), so it wasn't compared.`;
    case 'failed':
      return `The request to the source failed (${formatDetail(row.detail)}), so there is nothing to compare.`;
    case 'not_found':
      return 'Not found at source.';
  }
}
