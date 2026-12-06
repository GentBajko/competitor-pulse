import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ConfigError, describeConfig, loadConfig, type Config } from './config.ts';
import { createDb } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { buildApp } from './http/app.ts';
import { Poller } from './polling/poller.ts';
import { createSource } from './source/index.ts';
import { createLlmClient } from './summaries/llm-client.ts';
import { SummaryWorker } from './summaries/worker.ts';

const FRONTEND_DIST = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));

function readConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const config = readConfig();
const { pool, db } = createDb(config.databaseUrl);
const staticDir = existsSync(FRONTEND_DIST) ? FRONTEND_DIST : null;

const app = await buildApp({
  staticDir,
  logLevel: config.server.logLevel,
  api: { db, dailyCap: config.llm.dailyCap },
  checkDatabase: async () => {
    try {
      await pool.query('select 1');
      return true;
    } catch {
      return false;
    }
  },
});
app.log.info({ config: describeConfig(config) }, 'starting');

await runMigrations(pool);
app.log.info('migrations applied');
if (!staticDir) app.log.warn('frontend build not found; serving the API only');

await app.listen({ host: config.server.host, port: config.server.port });

const source = createSource(config.source);
const poller = new Poller({
  db,
  fetchListing: (id, signal) => source.fetchListing(id, signal),
  intervalSeconds: config.source.pollIntervalSeconds,
  log: app.log,
});
poller.start();
app.log.info({ intervalSeconds: config.source.pollIntervalSeconds }, 'poller started');

// Summaries run separately from polling: a slow or failing LLM can't hold up or lose a poll.
const llm = createLlmClient(config.llm);
const summaryWorker = new SummaryWorker({
  db,
  summarize: (prompt, signal) => llm.summarize(prompt, signal),
  dailyCap: config.llm.dailyCap,
  log: app.log,
});
summaryWorker.start();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, 'shutting down');
    void Promise.all([poller.stop(), summaryWorker.stop()])
      .then(() => app.close())
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}
