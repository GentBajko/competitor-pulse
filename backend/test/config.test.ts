import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

describe('loadConfig', () => {
  it('uses production defaults and localhost URLs when nothing is set', () => {
    const config = loadConfig({});
    expect(config.source).toEqual({
      baseUrl: 'http://localhost:4002',
      rateLimitPerSecond: 5,
      timeoutMs: 10_000,
      pollIntervalSeconds: 900,
    });
    expect(config.llm).toEqual({
      baseUrl: 'http://localhost:4001/v1',
      apiKey: undefined,
      model: 'mock-llm',
      timeoutMs: 15_000,
      dailyCap: 2000,
    });
    expect(config.server).toEqual({ host: '127.0.0.1', port: 4000, logLevel: 'info' });
    expect(config.databaseUrl).toMatch(/^postgres:\/\/.+@localhost:55432\//);
  });

  it('treats empty strings as unset, as docker compose passes them', () => {
    const config = loadConfig({ POLL_INTERVAL_SECONDS: '', LLM_API_KEY: '', SOURCE_BASE_URL: '' });
    expect(config.source.pollIntervalSeconds).toBe(900);
    expect(config.source.baseUrl).toBe('http://localhost:4002');
    expect(config.llm.apiKey).toBeUndefined();
  });

  it('parses overrides and strips trailing slashes from base URLs', () => {
    const config = loadConfig({
      SOURCE_BASE_URL: 'http://listing-source:4002/',
      LLM_BASE_URL: 'http://mock-llm:4001/v1/',
      POLL_INTERVAL_SECONDS: '60',
      SOURCE_RATE_LIMIT_PER_SECOND: '4.5',
      LLM_DAILY_CAP: '10',
      LLM_API_KEY: 'sk-test',
      PORT: '8080',
    });
    expect(config.source.baseUrl).toBe('http://listing-source:4002');
    expect(config.llm.baseUrl).toBe('http://mock-llm:4001/v1');
    expect(config.source.pollIntervalSeconds).toBe(60);
    expect(config.source.rateLimitPerSecond).toBe(4.5);
    expect(config.llm.dailyCap).toBe(10);
    expect(config.llm.apiKey).toBe('sk-test');
    expect(config.server.port).toBe(8080);
  });

  it.each([
    ['SOURCE_BASE_URL', 'not a url'],
    ['LLM_BASE_URL', 'ftp://example.com'],
    ['POLL_INTERVAL_SECONDS', '0'],
    ['POLL_INTERVAL_SECONDS', 'abc'],
    ['SOURCE_RATE_LIMIT_PER_SECOND', '-1'],
    ['LLM_DAILY_CAP', '1.5'],
    ['LOG_LEVEL', 'loud'],
  ])('rejects %s=%s with an error naming the variable', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
    expect(() => loadConfig({ [name]: value })).toThrow(name);
  });

  it('allows a daily LLM cap of 0 (summaries switched off)', () => {
    expect(loadConfig({ LLM_DAILY_CAP: '0' }).llm.dailyCap).toBe(0);
  });
});
