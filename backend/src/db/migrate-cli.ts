// `npm run db:migrate`: applies migrations once and exits (the app also does this on startup).
import { loadConfig } from '../config.ts';
import { createDb } from './client.ts';
import { runMigrations } from './migrate.ts';

const { pool } = createDb(loadConfig(process.env).databaseUrl);
try {
  await runMigrations(pool);
  console.log('Migrations applied.');
} finally {
  await pool.end();
}
