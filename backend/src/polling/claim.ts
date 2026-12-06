import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';

/**
 * How long a claim protects a competitor from being claimed again. A poll that isn't saved by
 * POLL_DEADLINE_MS is recorded as failed, so a live poller never outlives its claim; if the
 * process dies (SIGKILL, OOM), the claim expires and the competitor is polled within a minute.
 */
export const CLAIM_LEASE_SECONDS = 60;
/** Longest a single poll may take: 3 attempts x 10 s timeout, backoff, limiter queue, a 429 pause. */
export const POLL_DEADLINE_MS = 50_000;

/**
 * Claims up to `limit` due competitors, oldest-due first, and pushes their next poll a full
 * interval ahead in the same statement. SKIP LOCKED lets several pollers claim concurrently
 * without ever getting the same competitor, and because the bump commits before any fetch
 * starts, a crash or restart can at worst skip one poll, never double it. Under overload
 * every competitor falls behind evenly, because the most overdue are always claimed first.
 * A competitor whose previous fetch is still running is not claimed again (claimed_until), so a
 * fetch slower than the interval delays the next poll instead of overlapping it.
 */
export async function claimDue(db: Db, limit: number, intervalSeconds: number): Promise<string[]> {
  const result = await db.execute<{ id: string; was_due: Date }>(sql`
    with due as (
      select id, next_poll_at
      from competitors
      where next_poll_at <= now() and deleted_at is null
        and (claimed_until is null or claimed_until < now())
      order by next_poll_at, id
      limit ${limit}
      for update skip locked
    )
    update competitors c
    set next_poll_at = now() + make_interval(secs => ${intervalSeconds}),
        claimed_until = now() + make_interval(secs => ${CLAIM_LEASE_SECONDS})
    from due
    where c.id = due.id
    returning c.id, due.next_poll_at as was_due
  `);
  // RETURNING has no order; restore oldest-due first.
  return result.rows
    .toSorted((a, b) => new Date(a.was_due).getTime() - new Date(b.was_due).getTime())
    .map((row) => row.id);
}

/** Releases a claim without recording a poll (the fetch or the save failed). */
export async function releaseClaim(db: Db, competitorId: string): Promise<void> {
  await db.execute(sql`update competitors set claimed_until = null where id = ${competitorId}`);
}
