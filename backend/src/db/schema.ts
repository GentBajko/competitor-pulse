import {
  bigint,
  boolean,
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
    // Change-detection state, updated in the same transaction as each poll.
    availability: availability('availability').notNull().default('unknown'),
    /** Last good (complete) version: what the next good poll is compared against. */
    baselineVersionId: bigint('baseline_version_id', { mode: 'number' }),
    consecutiveNotFound: smallint('consecutive_not_found').notNull().default(0),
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
  (t) => [index('polls_competitor_fetched_at_idx').on(t.competitorId, t.fetchedAt.desc())],
);
