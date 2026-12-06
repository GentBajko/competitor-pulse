import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type pg from 'pg';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle/', import.meta.url));

// Arbitrary constant identifying "schema migrations" among advisory locks.
const MIGRATION_LOCK_KEY = 0x0c0_ffee;

/**
 * Applies pending drizzle-kit migrations. drizzle's migrator takes no lock of its own, so
 * we hold a Postgres advisory lock: app instances starting together apply each migration once.
 */
export async function runMigrations(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
    } finally {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}
