import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../src/db/migrate.ts';
import { createEmptyDatabase } from './db.ts';

const pools: pg.Pool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
});
const newPool = (url: string): pg.Pool => {
  const pool = new pg.Pool({ connectionString: url });
  pools.push(pool);
  return pool;
};

describe('runMigrations', () => {
  it('creates the schema on an empty database', async () => {
    const pool = newPool(await createEmptyDatabase());
    await runMigrations(pool);
    const { rows } = await pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'",
    );
    expect(rows.map((r) => r.table_name)).toContain('competitors');
  });

  it('is safe to run from several app instances at once, and applies each migration once', async () => {
    const url = await createEmptyDatabase();
    await Promise.all([
      runMigrations(newPool(url)),
      runMigrations(newPool(url)),
      runMigrations(newPool(url)),
    ]);
    await runMigrations(newPool(url));
    const pool = newPool(url);
    const applied = await pool.query<{ n: string }>(
      'select count(*) as n from drizzle.__drizzle_migrations',
    );
    const { readdirSync } = await import('node:fs');
    const files = readdirSync(new URL('../drizzle/', import.meta.url)).filter((f) =>
      f.endsWith('.sql'),
    );
    expect(Number(applied.rows[0]?.n)).toBe(files.length);
  });
});
