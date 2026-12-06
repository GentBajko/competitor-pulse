import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';

/** Creates a fresh, empty database on the test Postgres container and returns its URL. */
export async function createEmptyDatabase(): Promise<string> {
  const adminUrl = inject('databaseAdminUrl');
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A fresh database with all migrations applied, plus a drizzle handle on it. */
export async function createMigratedDatabase() {
  const { createDb } = await import('../src/db/client.ts');
  const { runMigrations } = await import('../src/db/migrate.ts');
  const handle = createDb(await createEmptyDatabase());
  await runMigrations(handle.pool);
  return handle;
}
