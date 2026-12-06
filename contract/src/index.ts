// The HTTP API contract. The backend serialises every response through these schemas and the
// frontend parses every response with them, so the two can't drift apart silently.
// The brief's contract is kept exactly; fields marked "extra" are additions on top of it.
import { z } from 'zod';

export const ErrorResponse = z.object({
  error: z.string(),
  message: z.string().optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const HealthResponse = z.object({
  status: z.enum(['ok', 'degraded']),
  database: z.enum(['ok', 'unreachable']),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** Ids are case-sensitive at the source, so they are taken as given (trimmed). */
export const CompetitorId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'letters, digits, ".", "_" or "-" (max 100)');

export const CreateCompetitorBody = z.object({ id: CompetitorId });
export type CreateCompetitorBody = z.infer<typeof CreateCompetitorBody>;

/**
 * not_polled_yet: added, no answer yet. listed: on the source. not_found: the source has never
 * returned a listing for this id. removed: was listed, then not found twice in a row.
 */
export const SourceStatus = z.enum(['not_polled_yet', 'listed', 'not_found', 'removed']);
export type SourceStatus = z.infer<typeof SourceStatus>;

export const Competitor = z.object({
  id: z.string(),
  // extra:
  sourceStatus: SourceStatus,
  title: z.string().nullable(),
  lastPolledAt: z.iso.datetime().nullable(),
  lastChangeAt: z.iso.datetime().nullable(),
  changedInLast24h: z.boolean(),
});
export type Competitor = z.infer<typeof Competitor>;
export const CompetitorList = z.array(Competitor);

export const FieldChange = z.object({
  field: z.enum(['title', 'tagline', 'price', 'description']),
  before: z.string(),
  after: z.string(),
});
export type FieldChange = z.infer<typeof FieldChange>;

export const Snapshot = z.object({
  fetchedAt: z.iso.datetime(),
  // Null when the poll returned no usable listing (failed, not found or incomplete).
  title: z.string().nullable(),
  tagline: z.string().nullable(),
  price: z.string().nullable(),
  description: z.string().nullable(),
  /** Whether this differs, in a way that matters, from the previous good snapshot. */
  changed: z.boolean(),
  summary: z.string().nullable(),
  // extra:
  id: z.number().int(),
  outcome: z.enum(['ok', 'incomplete', 'not_found', 'failed']),
  event: z.enum(['baseline', 'changed', 'removed', 'returned']).nullable(),
  /** Why `summary` is null, in one sentence. Null exactly when there is a summary. */
  summaryReason: z.string().nullable(),
  summaryStatus: z.enum(['pending', 'ready', 'failed', 'unusable', 'cap_reached']).nullable(),
  /** For changed/returned snapshots: what changed versus the previous good snapshot. */
  changes: z.array(FieldChange).nullable(),
  /** Failure reason or incomplete fields, e.g. "timeout" or "price:unparseable". */
  detail: z.string().nullable(),
});
export type Snapshot = z.infer<typeof Snapshot>;
export const SnapshotList = z.array(Snapshot);

export const SnapshotQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Opaque cursor from the X-Next-Cursor header of the previous page. */
  before: z.string().optional(),
});
export type SnapshotQuery = z.infer<typeof SnapshotQuery>;

/** Response header carrying the cursor for the next (older) page; absent on the last page. */
export const NEXT_CURSOR_HEADER = 'x-next-cursor';
