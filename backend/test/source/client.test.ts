// The source client against a real local HTTP server that misbehaves the ways the provided
// source does (docs/source-notes.md 1.7–1.9).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSourceClient, type SourceClientOptions } from '../../src/source/client.ts';
import { RateLimiter } from '../../src/source/rate-limiter.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
type Hit = { url: string; at: number };

const json =
  (status: number, body: unknown, headers: Record<string, string> = {}): Handler =>
  (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
const html =
  (status: number, body: string): Handler =>
  (_req, res) => {
    res.writeHead(status, { 'content-type': 'text/html' });
    res.end(body);
  };
const hang: Handler = () => {
  /* never answers, like timeoutRate */
};

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((close) => close()));
});

/** Answers the n-th request with handlers[n] (the last handler repeats). */
async function fakeSource(...handlers: Handler[]) {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    const handler = handlers[Math.min(hits.length, handlers.length - 1)] ?? hang;
    hits.push({ url: req.url ?? '', at: Date.now() });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

const listing = {
  id: 'acme-crm',
  title: 'Acme CRM',
  tagline: 't',
  price: '$39/mo',
  description: 'd',
};

function client(baseUrl: string, overrides: Partial<SourceClientOptions> = {}) {
  const limiter = new RateLimiter({ requestsPerSecond: 1000 });
  const acquire = vi.spyOn(limiter, 'acquire');
  const sourceClient = createSourceClient({
    baseUrl,
    limiter,
    timeoutMs: 200,
    maxRetries: 2,
    backoffBaseMs: 5,
    ...overrides,
  });
  return { sourceClient, limiter, acquire };
}

describe('createSourceClient().fetchListing', () => {
  it('returns the parsed body of a 200', async () => {
    const src = await fakeSource(json(200, listing));
    const { sourceClient } = client(src.baseUrl);
    await expect(sourceClient.fetchListing('acme-crm')).resolves.toEqual({
      kind: 'ok',
      body: listing,
      attempts: 1,
    });
    expect(src.hits.map((h) => h.url)).toEqual(['/listings/acme-crm']);
  });

  it('encodes the id into the path', async () => {
    const src = await fakeSource(json(404, { error: 'not_found' }));
    await client(src.baseUrl).sourceClient.fetchListing('a b/c');
    expect(src.hits[0]?.url).toBe('/listings/a%20b%2Fc');
  });

  it('treats 404 as not found and does not retry', async () => {
    const src = await fakeSource(json(404, { error: 'not_found' }));
    await expect(client(src.baseUrl).sourceClient.fetchListing('gone')).resolves.toEqual({
      kind: 'not_found',
      attempts: 1,
    });
    expect(src.hits).toHaveLength(1);
  });

  it('retries 5xx (JSON or HTML) and timeouts, each attempt through the shared limiter', async () => {
    const src = await fakeSource(
      json(503, { error: 'service_unavailable' }),
      hang,
      json(200, listing),
    );
    const { sourceClient, acquire } = client(src.baseUrl);
    await expect(sourceClient.fetchListing('acme-crm')).resolves.toMatchObject({
      kind: 'ok',
      attempts: 3,
    });
    expect(acquire).toHaveBeenCalledTimes(3);
  });

  it('gives up after maxRetries with the last failure reason', async () => {
    const src = await fakeSource(html(502, '<html><body><h1>502 Bad Gateway</h1></body></html>'));
    await expect(client(src.baseUrl).sourceClient.fetchListing('acme-crm')).resolves.toMatchObject({
      kind: 'failed',
      reason: 'server_error',
      detail: 'HTTP 502',
      attempts: 3,
    });
  });

  it('times out a request that never answers', async () => {
    const src = await fakeSource(hang);
    const started = Date.now();
    await expect(
      client(src.baseUrl, { maxRetries: 0 }).sourceClient.fetchListing('acme-crm'),
    ).resolves.toMatchObject({ kind: 'failed', reason: 'timeout', attempts: 1 });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('reports a refused connection as a network failure', async () => {
    const src = await fakeSource(json(200, listing));
    await servers.pop()?.();
    await expect(
      client(src.baseUrl, { maxRetries: 1 }).sourceClient.fetchListing('acme-crm'),
    ).resolves.toMatchObject({ kind: 'failed', reason: 'network', attempts: 2 });
  });

  it('reports a 200 that is not JSON without retrying', async () => {
    const src = await fakeSource(html(200, '<html>maintenance</html>'));
    await expect(client(src.baseUrl).sourceClient.fetchListing('acme-crm')).resolves.toMatchObject({
      kind: 'failed',
      reason: 'invalid_json',
      attempts: 1,
    });
  });

  it('refuses an oversized body without retrying (review finding)', async () => {
    const src = await fakeSource(json(200, { ...listing, description: 'x'.repeat(2_000_000) }));
    await expect(client(src.baseUrl).sourceClient.fetchListing('acme-crm')).resolves.toMatchObject({
      kind: 'failed',
      reason: 'too_large',
      attempts: 1,
    });
  });

  it('does not retry other 4xx statuses', async () => {
    const src = await fakeSource(json(403, { error: 'forbidden' }));
    await expect(client(src.baseUrl).sourceClient.fetchListing('acme-crm')).resolves.toMatchObject({
      kind: 'failed',
      reason: 'unexpected_status',
      detail: 'HTTP 403',
      attempts: 1,
    });
  });

  it('on 429 pauses every request until Retry-After, then retries', async () => {
    const src = await fakeSource(
      json(429, { error: 'rate_limited' }, { 'retry-after': '1' }),
      json(200, listing),
    );
    const { sourceClient } = client(src.baseUrl);
    const first = sourceClient.fetchListing('acme-crm');
    await vi.waitFor(() => expect(src.hits).toHaveLength(1));
    // A different competitor asked for after the 429 also waits for the pause.
    const second = sourceClient.fetchListing('orbit-hr');
    await expect(first).resolves.toMatchObject({ kind: 'ok', attempts: 2 });
    await expect(second).resolves.toMatchObject({ kind: 'ok', attempts: 1 });
    const [rateLimited, ...after] = src.hits;
    for (const hit of after) expect(hit.at - (rateLimited?.at ?? 0)).toBeGreaterThanOrEqual(950);
  });

  it('stops at once, without further requests, when its signal is aborted (review finding)', async () => {
    const src = await fakeSource(json(503, { error: 'service_unavailable' }), hang);
    const { sourceClient } = client(src.baseUrl, {
      timeoutMs: 5000,
      maxRetries: 5,
      backoffBaseMs: 300,
    });
    const started = Date.now();
    const outcome = await sourceClient.fetchListing('acme-crm', AbortSignal.timeout(400));
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'deadline' });
    expect(Date.now() - started).toBeLessThan(1000);
    const hitsAtAbort = src.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(src.hits.length).toBe(hitsAtAbort);
  });

  it('gives up as rate_limited when 429s keep coming', async () => {
    const src = await fakeSource(json(429, { error: 'rate_limited' }, { 'retry-after': '0' }));
    await expect(
      client(src.baseUrl, { maxRateLimitRetries: 2 }).sourceClient.fetchListing('acme-crm'),
    ).resolves.toMatchObject({ kind: 'failed', reason: 'rate_limited', attempts: 3 });
  });
});
