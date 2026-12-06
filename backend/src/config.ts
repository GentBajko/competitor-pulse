import { z } from 'zod';

// Every setting comes from the environment. Code defaults are the production numbers from the
// brief plus localhost URLs for running outside Docker; docker-compose overrides what differs.
// z.httpUrl() would reject docker-compose hostnames such as `listing-source` (no TLD).
const httpUrl = () => z.url({ protocol: /^https?$/ });

const EnvSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .url()
    .default('postgres://competitor_pulse:competitor_pulse@localhost:55432/competitor_pulse'),

  SOURCE_BASE_URL: httpUrl().default('http://localhost:4002'),
  SOURCE_RATE_LIMIT_PER_SECOND: z.coerce.number().positive().default(5),
  SOURCE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().positive().default(900),

  LLM_BASE_URL: httpUrl().default('http://localhost:4001/v1'),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default('mock-llm'),
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  LLM_DAILY_CAP: z.coerce.number().int().nonnegative().default(2000),
});

export type LogLevel = z.infer<typeof EnvSchema>['LOG_LEVEL'];

export type Config = {
  server: { host: string; port: number; logLevel: LogLevel };
  databaseUrl: string;
  source: {
    baseUrl: string;
    rateLimitPerSecond: number;
    timeoutMs: number;
    pollIntervalSeconds: number;
  };
  llm: {
    baseUrl: string;
    apiKey: string | undefined;
    model: string;
    timeoutMs: number;
    dailyCap: number;
  };
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

export function loadConfig(env: Record<string, string | undefined>): Config {
  // `VAR=` (as docker compose passes unset optional values) means "use the default".
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ''),
  );
  const parsed = EnvSchema.safeParse(present);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    server: { host: e.HOST, port: e.PORT, logLevel: e.LOG_LEVEL },
    databaseUrl: e.DATABASE_URL,
    source: {
      baseUrl: withoutTrailingSlash(e.SOURCE_BASE_URL),
      rateLimitPerSecond: e.SOURCE_RATE_LIMIT_PER_SECOND,
      timeoutMs: e.SOURCE_TIMEOUT_MS,
      pollIntervalSeconds: e.POLL_INTERVAL_SECONDS,
    },
    llm: {
      baseUrl: withoutTrailingSlash(e.LLM_BASE_URL),
      apiKey: e.LLM_API_KEY,
      model: e.LLM_MODEL,
      timeoutMs: e.LLM_TIMEOUT_MS,
      dailyCap: e.LLM_DAILY_CAP,
    },
  };
}

/** The config with secrets masked, for the startup log line. */
export function describeConfig(config: Config): Record<string, unknown> {
  const db = new URL(config.databaseUrl);
  if (db.password) db.password = '***';
  return {
    ...config,
    databaseUrl: db.toString(),
    llm: { ...config.llm, apiKey: config.llm.apiKey ? '***' : undefined },
  };
}
