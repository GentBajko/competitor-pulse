import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from './client.ts';
import { competitors } from './schema.ts';

/**
 * Starts tracking a competitor, due for polling immediately. A previously removed competitor
 * is restored with its history. Returns 'exists' if it is already tracked.
 */
export async function addCompetitor(
  db: Db,
  id: string,
): Promise<'created' | 'restored' | 'exists'> {
  const rows = await db
    .insert(competitors)
    .values({ id })
    .onConflictDoUpdate({
      target: competitors.id,
      set: { deletedAt: null, nextPollAt: sql`now()` },
      setWhere: sql`${competitors.deletedAt} is not null`,
    })
    .returning({ inserted: sql<boolean>`xmax = 0` });
  const [row] = rows;
  if (!row) return 'exists';
  return row.inserted ? 'created' : 'restored';
}

/** Stops polling a competitor; its history stays. Returns false if it isn't tracked. */
export async function removeCompetitor(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(competitors)
    .set({ deletedAt: sql`now()` })
    .where(and(eq(competitors.id, id), isNull(competitors.deletedAt)))
    .returning({ id: competitors.id });
  return rows.length > 0;
}
