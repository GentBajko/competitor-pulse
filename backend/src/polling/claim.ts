import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';

/**
 * Claims up to `limit` due competitors, oldest-due first, and pushes their next poll a full
 * interval ahead in the same statement. SKIP LOCKED lets several pollers claim concurrently
 * without ever getting the same competitor, and because the bump commits before any fetch
 * starts, a crash or restart can at worst skip one poll, never double it. Under overload
 * every competitor falls behind evenly, because the most overdue are always claimed first.
 */
export async function claimDue(db: Db, limit: number, intervalSeconds: number): Promise<string[]> {
  const result = await db.execute<{ id: string; was_due: Date }>(sql`
    with due as (
      select id, next_poll_at
      from competitors
      where next_poll_at <= now() and deleted_at is null
      order by next_poll_at, id
      limit ${limit}
      for update skip locked
    )
    update competitors c
    set next_poll_at = now() + make_interval(secs => ${intervalSeconds})
    from due
    where c.id = due.id
    returning c.id, due.next_poll_at as was_due
  `);
  // RETURNING has no order; restore oldest-due first.
  return result.rows
    .toSorted((a, b) => new Date(a.was_due).getTime() - new Date(b.was_due).getTime())
    .map((row) => row.id);
}
