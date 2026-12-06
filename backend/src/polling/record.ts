// Saves one poll: the poll row, its listing version (stored once per distinct content) and the
// competitor's change-detection state, all in one transaction. The competitor row is locked
// for the duration, so two writers for the same competitor can't interleave.
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { competitors, listingVersions, polls, summaries } from '../db/schema.ts';
import type { Listing } from '../listing/normalize.ts';
import { detectChange, isChange, type Observation, type PollEvent } from './detect.ts';

export type PollResult = {
  competitorId: string;
  fetchedAt: Date;
  attempts: number;
  durationMs: number;
  result:
    | { outcome: 'ok'; listing: Listing; hash: string }
    | { outcome: 'incomplete'; detail: string }
    | { outcome: 'not_found' }
    | { outcome: 'failed'; detail: string };
};

export type RecordedPoll = {
  pollId: number;
  event: PollEvent | null;
  versionId: number | null;
  previousVersionId: number | null;
};

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

async function upsertVersion(tx: Tx, competitorId: string, listing: Listing, hash: string) {
  const [inserted] = await tx
    .insert(listingVersions)
    .values({ competitorId, hash, ...listing })
    .onConflictDoNothing({ target: [listingVersions.competitorId, listingVersions.hash] })
    .returning({ id: listingVersions.id });
  if (inserted) return inserted.id;
  const [existing] = await tx
    .select({ id: listingVersions.id })
    .from(listingVersions)
    .where(and(eq(listingVersions.competitorId, competitorId), eq(listingVersions.hash, hash)));
  if (!existing) throw new Error(`listing version ${competitorId}/${hash} vanished`);
  return existing.id;
}

export const TEMPLATE_REMOVED = 'Listing removed: the source answered "not found" twice in a row.';
export const TEMPLATE_RETURNED_SAME =
  'Listing is back on the source, with the same content as before.';
export const TEMPLATE_RETURNED_INCOMPLETE =
  'Listing is back on the source. Its first response was incomplete, so the content is compared on the next good poll.';

/**
 * Every change gets a summary row in the same transaction as the poll. Removed/returned get a
 * fixed text now (no LLM call); content changes are left pending for the summary worker, so
 * the poll is safely saved whatever happens to the LLM later.
 */
function initialSummary(
  event: PollEvent | null,
  versionId: number | null,
  previousVersionId: number | null,
): { status: 'ready' | 'pending'; source: 'template' | 'llm'; text: string | null } | null {
  switch (event) {
    case 'changed':
      return { status: 'pending', source: 'llm', text: null };
    case 'removed':
      return { status: 'ready', source: 'template', text: TEMPLATE_REMOVED };
    case 'returned':
      if (versionId === null)
        return { status: 'ready', source: 'template', text: TEMPLATE_RETURNED_INCOMPLETE };
      if (versionId === previousVersionId)
        return { status: 'ready', source: 'template', text: TEMPLATE_RETURNED_SAME };
      return { status: 'pending', source: 'llm', text: null };
    case 'baseline':
    case null:
      return null;
  }
}

/** Returns null when the competitor was removed while its fetch was in flight. */
export async function recordPoll(db: Db, poll: PollResult): Promise<RecordedPoll | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        availability: competitors.availability,
        baselineVersionId: competitors.baselineVersionId,
        consecutiveNotFound: competitors.consecutiveNotFound,
        baselineHash: listingVersions.hash,
      })
      .from(competitors)
      .leftJoin(listingVersions, eq(listingVersions.id, competitors.baselineVersionId))
      .where(and(eq(competitors.id, poll.competitorId), isNull(competitors.deletedAt)))
      .for('update', { of: competitors });
    if (!current) return null;

    const { result } = poll;
    const observation: Observation =
      result.outcome === 'ok' ? { outcome: 'ok', hash: result.hash } : { outcome: result.outcome };
    const detection = detectChange(
      {
        availability: current.availability,
        baselineHash: current.baselineHash,
        consecutiveNotFound: current.consecutiveNotFound,
      },
      observation,
    );

    const versionId =
      result.outcome === 'ok'
        ? await upsertVersion(tx, poll.competitorId, result.listing, result.hash)
        : null;
    const previousVersionId = detection.compareWith === null ? null : current.baselineVersionId;

    const [inserted] = await tx
      .insert(polls)
      .values({
        competitorId: poll.competitorId,
        fetchedAt: poll.fetchedAt,
        outcome: result.outcome,
        event: detection.event,
        changed: isChange(detection.event),
        versionId,
        previousVersionId,
        detail: 'detail' in result ? result.detail : null,
        attempts: poll.attempts,
        durationMs: poll.durationMs,
      })
      .returning({ id: polls.id });
    if (!inserted) throw new Error('poll insert returned no row');

    const summary = initialSummary(detection.event, versionId, previousVersionId);
    if (summary) await tx.insert(summaries).values({ pollId: inserted.id, ...summary });

    await tx
      .update(competitors)
      .set({
        availability: detection.state.availability,
        consecutiveNotFound: detection.state.consecutiveNotFound,
        baselineVersionId: versionId ?? current.baselineVersionId,
        lastPolledAt: poll.fetchedAt,
        claimedUntil: null,
        ...(isChange(detection.event) ? { lastChangeAt: poll.fetchedAt } : {}),
      })
      .where(eq(competitors.id, poll.competitorId));

    return { pollId: inserted.id, event: detection.event, versionId, previousVersionId };
  });
}
