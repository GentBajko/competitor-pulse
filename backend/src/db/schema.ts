import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { Price } from '../listing/price.ts';

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const bigId = () => bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity();

/** Whether the competitor is on the source, as far as we know. */
export const availability = pgEnum('availability', ['unknown', 'listed', 'removed']);

export const competitors = pgTable(
  'competitors',
  {
    id: text('id').primaryKey(),
    createdAt: tz('created_at').notNull().defaultNow(),
    // Scheduling: due when next_poll_at <= now(); bumped when a poller claims the competitor.
    nextPollAt: tz('next_poll_at').notNull().defaultNow(),
    /** Set while a poller is fetching this competitor; cleared when the poll is saved. */
    claimedUntil: tz('claimed_until'),
    // Change-detection state, updated in the same transaction as each poll.
    availability: availability('availability').notNull().default('unknown'),
    /** Last good (complete) version: what the next good poll is compared against. */
    baselineVersionId: bigint('baseline_version_id', { mode: 'number' }),
    consecutiveNotFound: smallint('consecutive_not_found').notNull().default(0),
    /** The same incomplete fields in a row (see detect.ts); capped, so a smallint is enough. */
    incompleteSignature: text('incomplete_signature'),
    incompleteStreak: smallint('incomplete_streak').notNull().default(0),
    /** Denormalised from polls (same transaction) so listing competitors never scans history. */
    lastPolledAt: tz('last_polled_at'),
    lastChangeAt: tz('last_change_at'),
    /** Set when the user removes the competitor: polling stops, history is kept. */
    deletedAt: tz('deleted_at'),
  },
  (t) => [index('competitors_next_poll_at_idx').on(t.nextPollAt)],
);

/** Each distinct version of a competitor's listing, stored once. */
export const listingVersions = pgTable(
  'listing_versions',
  {
    id: bigId(),
    competitorId: text('competitor_id')
      .notNull()
      .references(() => competitors.id, { onDelete: 'cascade' }),
    hash: text('hash').notNull(),
    title: text('title').notNull(),
    tagline: text('tagline').notNull(),
    priceText: text('price_text').notNull(),
    price: jsonb('price').$type<Price>().notNull(),
    description: text('description').notNull(),
    firstSeenAt: tz('first_seen_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('listing_versions_competitor_hash_idx').on(t.competitorId, t.hash)],
);

export const pollOutcome = pgEnum('poll_outcome', ['ok', 'incomplete', 'not_found', 'failed']);

/**
 * What a poll meant for the timeline. null: nothing happened (unchanged, failed, incomplete,
 * first not-found…). baseline: first good version. changed: content differs from the baseline.
 * removed / returned: availability changed.
 */
export const pollEvent = pgEnum('poll_event', ['baseline', 'changed', 'removed', 'returned']);

/** One row per poll, kept small: content lives in listing_versions. */
export const polls = pgTable(
  'polls',
  {
    id: bigId(),
    competitorId: text('competitor_id')
      .notNull()
      .references(() => competitors.id, { onDelete: 'cascade' }),
    fetchedAt: tz('fetched_at').notNull(),
    outcome: pollOutcome('outcome').notNull(),
    event: pollEvent('event'),
    /** The version this poll saw (outcome ok only). */
    versionId: bigint('version_id', { mode: 'number' }).references(() => listingVersions.id),
    /** For changed/returned: the version it was compared against. */
    previousVersionId: bigint('previous_version_id', { mode: 'number' }).references(
      () => listingVersions.id,
    ),
    /** Failure reason, or which fields were incomplete, e.g. "timeout" or "price:unparseable". */
    detail: text('detail'),
    attempts: smallint('attempts').notNull(),
    durationMs: integer('duration_ms').notNull(),
    /** True when the poll counts as a change (event is changed, removed or returned). */
    changed: boolean('changed').notNull().default(false),
  },
  // Matches the timeline's keyset (fetched_at, id) so every page is an index range scan.
  (t) => [index('polls_timeline_idx').on(t.competitorId, t.fetchedAt.desc(), t.id.desc())],
);

/**
 * pending: waiting for the summary worker. ready: has text. failed: the LLM call failed
 * SUMMARY_MAX_ATTEMPTS times. unusable: the LLM answered but the answer wasn't usable.
 * cap_reached: the daily LLM cap was used up; never backfilled.
 */
export const summaryStatus = pgEnum('summary_status', [
  'pending',
  'ready',
  'failed',
  'unusable',
  'cap_reached',
]);
/** llm: written by the model. template: fixed text for removed/returned, no LLM call. */
export const summarySource = pgEnum('summary_source', ['llm', 'template']);

/** One per poll that counts as a change. Written after the poll is saved, never before. */
export const summaries = pgTable(
  'summaries',
  {
    pollId: bigint('poll_id', { mode: 'number' })
      .primaryKey()
      .references(() => polls.id, { onDelete: 'cascade' }),
    status: summaryStatus('status').notNull(),
    source: summarySource('source').notNull(),
    text: text('text'),
    attempts: smallint('attempts').notNull().default(0),
    /** Why the last attempt didn't produce a summary, e.g. "timeout" or "HTTP 502". */
    lastError: text('last_error'),
    /** When the worker may (re)try; also a lease, so a crashed worker's job is picked up again. */
    nextAttemptAt: tz('next_attempt_at').notNull().defaultNow(),
    createdAt: tz('created_at').notNull().defaultNow(),
    updatedAt: tz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('summaries_pending_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/** LLM calls per UTC day, retries included; incremented atomically against the cap. */
export const llmUsage = pgTable('llm_usage', {
  day: date('day', { mode: 'string' }).primaryKey(),
  calls: integer('calls').notNull(),
});
