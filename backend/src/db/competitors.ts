import type { Db } from './client.ts';
import { competitors } from './schema.ts';

/** Adds a competitor, due for polling immediately. Returns false if it was already tracked. */
export async function addCompetitor(db: Db, id: string): Promise<boolean> {
  const inserted = await db
    .insert(competitors)
    .values({ id })
    .onConflictDoNothing({ target: competitors.id })
    .returning({ id: competitors.id });
  return inserted.length > 0;
}
