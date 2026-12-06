// Saves one poll: the poll row, its listing version (stored once per distinct content) and the
// competitor's change-detection state, all in one transaction. The competitor row is locked
// for the duration, so two writers for the same competitor can't interleave.
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { competitors, listingVersions, polls, summaries } from '../db/schema.ts';
import type { Listing } from '../listing/normalize.ts';
import { formatPrice, type Price } from '../listing/price.ts';
import {
  detectChange,
  INCOMPLETE_POLLS_FOR_CHANGE,
  isChange,
  type ChangeNote,
  type Observation,
  type PollEvent,
} from './detect.ts';

export type PollResult = {
  competitorId: string;
  fetchedAt: Date;
  attempts: number;
  durationMs: number;
  result:
    | { outcome: 'ok'; listing: Listing; hash: string }
    /** detail: the incomplete fields, e.g. "price:unparseable"; priceText: the unreadable price. */
    | { outcome: 'incomplete'; detail: string; priceText?: string }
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
export const TEMPLATE_RETURNED_NO_BASELINE =
  'Listing is back on the source. There is no earlier complete version to compare it with.';
export const TEMPLATE_COMPLETE_AGAIN_SAME =
  'The listing is complete again, with the same content as before it became incomplete.';

type Baseline = {
  title: string | null;
  tagline: string | null;
  price: Price | null;
  description: string | null;
};

const FIELD_LABEL = {
  title: 'Name',
  tagline: 'Tagline',
  price: 'Price',
  description: 'Description',
} as const;

/** "Price can no longer be read: the listing now says "Contact sales" (it was $39/mo). …" */
export function describeIncomplete(
  detail: string,
  priceText: string | undefined,
  was: Baseline,
): string {
  const parts = detail.split(',').map((item) => {
    const [field, problem] = item.split(':') as [keyof typeof FIELD_LABEL, string];
    const label = FIELD_LABEL[field] ?? field;
    const before =
      field === 'price' ? (was.price ? formatPrice(was.price) : null) : (was[field] ?? null);
    const wasText =
      before === null ? '' : ` (it was ${field === 'price' ? before : JSON.stringify(before)})`;
    if (problem === 'too_long') return `${label} is now unusually long, so it can't be compared.`;
    return problem === 'unparseable' && priceText
      ? `${label} can no longer be read: the listing now says ${JSON.stringify(priceText.slice(0, 200))}${wasText}.`
      : `${label} is no longer on the listing${wasText}.`;
  });
  return `${parts.join(' ')} Seen in ${INCOMPLETE_POLLS_FOR_CHANGE} polls in a row.`;
}

type InitialSummary = {
  status: 'ready' | 'pending';
  source: 'template' | 'llm';
  text: string | null;
};
const template = (text: string): InitialSummary => ({ status: 'ready', source: 'template', text });
const forLlm: InitialSummary = { status: 'pending', source: 'llm', text: null };

/**
 * Every change gets a summary row in the same transaction as the poll. Availability and
 * completeness changes get a fixed text now (no LLM call); content changes between two good
 * versions are left pending for the summary worker, so the poll is safe whatever the LLM does.
 */
function initialSummary(
  event: PollEvent | null,
  note: ChangeNote | null,
  versionId: number | null,
  previousVersionId: number | null,
  incompleteText: () => string,
): InitialSummary | null {
  switch (event) {
    case 'changed':
      if (note === 'incomplete_confirmed') return template(incompleteText());
      if (note === 'complete_again' && versionId === previousVersionId) {
        return template(TEMPLATE_COMPLETE_AGAIN_SAME);
      }
      return forLlm;
    case 'removed':
      return template(TEMPLATE_REMOVED);
    case 'returned':
      if (versionId === null) return template(TEMPLATE_RETURNED_INCOMPLETE);
      if (previousVersionId === null) return template(TEMPLATE_RETURNED_NO_BASELINE);
      if (versionId === previousVersionId) return template(TEMPLATE_RETURNED_SAME);
      return forLlm;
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
        incompleteSignature: competitors.incompleteSignature,
        incompleteStreak: competitors.incompleteStreak,
        baselineHash: listingVersions.hash,
        baselineTitle: listingVersions.title,
        baselineTagline: listingVersions.tagline,
        baselinePrice: listingVersions.price,
        baselineDescription: listingVersions.description,
      })
      .from(competitors)
      .leftJoin(listingVersions, eq(listingVersions.id, competitors.baselineVersionId))
      .where(and(eq(competitors.id, poll.competitorId), isNull(competitors.deletedAt)))
      .for('update', { of: competitors });
    if (!current) return null;

    const { result } = poll;
    const observation: Observation =
      result.outcome === 'ok'
        ? { outcome: 'ok', hash: result.hash }
        : result.outcome === 'incomplete'
          ? { outcome: 'incomplete', signature: result.detail }
          : { outcome: result.outcome };
    const detection = detectChange(
      {
        availability: current.availability,
        baselineHash: current.baselineHash,
        consecutiveNotFound: current.consecutiveNotFound,
        incompleteSignature: current.incompleteSignature,
        incompleteStreak: current.incompleteStreak,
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

    const summary = initialSummary(
      detection.event,
      detection.note,
      versionId,
      previousVersionId,
      () =>
        describeIncomplete(
          result.outcome === 'incomplete' ? result.detail : '',
          result.outcome === 'incomplete' ? result.priceText : undefined,
          {
            title: current.baselineTitle,
            tagline: current.baselineTagline,
            price: current.baselinePrice,
            description: current.baselineDescription,
          },
        ),
    );
    if (summary) await tx.insert(summaries).values({ pollId: inserted.id, ...summary });

    await tx
      .update(competitors)
      .set({
        availability: detection.state.availability,
        consecutiveNotFound: detection.state.consecutiveNotFound,
        incompleteSignature: detection.state.incompleteSignature,
        incompleteStreak: detection.state.incompleteStreak,
        baselineVersionId: versionId ?? current.baselineVersionId,
        lastPolledAt: poll.fetchedAt,
        claimedUntil: null,
        ...(isChange(detection.event) ? { lastChangeAt: poll.fetchedAt } : {}),
      })
      .where(eq(competitors.id, poll.competitorId));

    return { pollId: inserted.id, event: detection.event, versionId, previousVersionId };
  });
}
