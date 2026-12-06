import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';

const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

/**
 * Takes one LLM call from today's budget (UTC day). Returns false once `dailyCap` calls have
 * been made today. Atomic: the increment and the cap check are one statement, so concurrent
 * workers (or replicas) can never overshoot the cap.
 */
export async function reserveLlmCall(db: Db, dailyCap: number, now = new Date()): Promise<boolean> {
  if (dailyCap <= 0) return false;
  const result = await db.execute<{ calls: number }>(sql`
    insert into llm_usage (day, calls) values (${utcDay(now)}, 1)
    on conflict (day) do update set calls = llm_usage.calls + 1
      where llm_usage.calls < ${dailyCap}
    returning calls
  `);
  return result.rows.length > 0;
}

export async function llmCallsOn(db: Db, now = new Date()): Promise<number> {
  const result = await db.execute<{ calls: number }>(
    sql`select calls from llm_usage where day = ${utcDay(now)}`,
  );
  return Number(result.rows[0]?.calls ?? 0);
}
