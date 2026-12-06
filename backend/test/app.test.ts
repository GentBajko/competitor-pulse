import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.ts';

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /api/health', () => {
  it('reports ok when the database answers', async () => {
    app = await buildApp({ checkDatabase: () => Promise.resolve(true), staticDir: null });
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', database: 'ok' });
  });

  it('reports 503 degraded when the database does not answer', async () => {
    app = await buildApp({ checkDatabase: () => Promise.resolve(false), staticDir: null });
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'degraded', database: 'unreachable' });
  });
});

describe('frontend serving', () => {
  const makeDist = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-dist-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>CompetitorPulse</title>');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log(1)');
    return dir;
  };

  it('serves index.html for / and for client-side routes', async () => {
    app = await buildApp({ checkDatabase: () => Promise.resolve(true), staticDir: makeDist() });
    for (const url of ['/', '/competitors/acme-crm']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain('<title>CompetitorPulse</title>');
    }
  });

  it('serves assets, and 404s missing assets and unknown API routes as JSON', async () => {
    app = await buildApp({ checkDatabase: () => Promise.resolve(true), staticDir: makeDist() });
    expect((await app.inject({ method: 'GET', url: '/assets/app.js' })).body).toBe(
      'console.log(1)',
    );
    for (const url of ['/assets/missing.js', '/api/nope']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: 'not_found' });
    }
  });

  it('answers JSON 404 for everything when there is no frontend build', async () => {
    app = await buildApp({ checkDatabase: () => Promise.resolve(true), staticDir: null });
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });
});
