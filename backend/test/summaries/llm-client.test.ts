// The LLM client against a local fake OpenAI-compatible server, including the things the mock
// LLM can't simulate (docs/source-notes.md 2.3): garbage answers, cut-off answers, errors
// inside a 200 (OpenRouter does this), hangs.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLlmClient } from '../../src/summaries/llm-client.ts';

type Handler = (res: ServerResponse) => void;
type Seen = { url: string; headers: IncomingMessage['headers']; body: unknown };

const closers: Array<() => void> = [];
afterEach(() => {
  closers.splice(0).forEach((close) => close());
});

async function fakeLlm(handler: Handler) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(raw) as unknown });
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen };
}

const reply =
  (status: number, body: unknown): Handler =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
const completion = (content: unknown, finish_reason = 'stop') => ({
  id: 'x',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
});

const messages = [
  { role: 'system' as const, content: 'sys' },
  { role: 'user' as const, content: 'Price changed from "$39/mo" to "$29/mo".' },
];

function client(baseUrl: string, apiKey?: string) {
  return createLlmClient({ baseUrl, apiKey, model: 'openai/gpt-4o-mini', timeoutMs: 300 });
}

describe('createLlmClient().summarize', () => {
  it('posts an OpenAI-style request and returns the cleaned answer', async () => {
    const llm = await fakeLlm(
      reply(200, completion('  "Price dropped from $39 to $29 a month."\n')),
    );
    await expect(client(llm.baseUrl, 'sk-or-test').summarize({ messages })).resolves.toEqual({
      kind: 'ok',
      text: 'Price dropped from $39 to $29 a month.',
    });
    const [request] = llm.seen;
    expect(request?.url).toBe('/v1/chat/completions');
    expect(request?.headers.authorization).toBe('Bearer sk-or-test');
    expect(request?.body).toMatchObject({ model: 'openai/gpt-4o-mini', messages });
  });

  it('sends no Authorization header without a key (the mock needs none)', async () => {
    const llm = await fakeLlm(reply(200, completion('Fine.')));
    await client(llm.baseUrl).summarize({ messages });
    expect(llm.seen[0]?.headers.authorization).toBeUndefined();
  });

  it('accepts the mock LLM answer shape', async () => {
    const llm = await fakeLlm(
      reply(
        200,
        completion('Mock AI summary (not a real model). Based on what you sent: "Price changed"'),
      ),
    );
    await expect(client(llm.baseUrl).summarize({ messages })).resolves.toMatchObject({
      kind: 'ok',
    });
  });

  it.each([
    ['5xx', reply(500, { error: { message: 'mock-llm-server: injected failure' } }), 'HTTP 500'],
    ['429', reply(429, { error: { code: 429, message: 'Rate limit exceeded' } }), 'HTTP 429'],
    [
      'error inside a 200',
      reply(200, { error: { code: 502, message: 'Provider disconnected' }, choices: [] }),
      'provider error 502',
    ],
    ['finish_reason error', reply(200, completion('', 'error')), 'provider error'],
  ])('%s is a retryable error', async (_name, handler, detail) => {
    const llm = await fakeLlm(handler);
    await expect(client(llm.baseUrl).summarize({ messages })).resolves.toEqual({
      kind: 'error',
      retryable: true,
      detail: expect.stringContaining(detail) as string,
    });
  });

  it('times out a hung call as a retryable error', async () => {
    const llm = await fakeLlm(() => undefined);
    await expect(client(llm.baseUrl).summarize({ messages })).resolves.toEqual({
      kind: 'error',
      retryable: true,
      detail: 'timeout',
    });
  });

  it.each([
    ['401', 401],
    ['400 (e.g. unknown model)', 400],
  ])('%s is an error retrying cannot fix', async (_name, status) => {
    const llm = await fakeLlm(reply(status, { error: { message: 'nope' } }));
    await expect(client(llm.baseUrl).summarize({ messages })).resolves.toMatchObject({
      kind: 'error',
      retryable: false,
    });
  });

  it.each([
    ['not JSON', reply(200, '<html>oops</html>'), 'not JSON'],
    ['no choices', reply(200, { choices: [] }), 'unexpected response shape'],
    ['empty content', reply(200, completion('   ')), 'empty answer'],
    ['null content', reply(200, completion(null)), 'empty answer'],
    ['cut off', reply(200, completion('The price', 'length')), 'cut off'],
    ['too long', reply(200, completion('word '.repeat(200))), 'too long'],
    ['no words', reply(200, completion('... --- ...')), 'no words'],
  ])('%s is unusable (garbage, not retried)', async (_name, handler, detail) => {
    const llm = await fakeLlm(handler);
    await expect(client(llm.baseUrl).summarize({ messages })).resolves.toEqual({
      kind: 'unusable',
      detail: expect.stringContaining(detail) as string,
    });
  });
});
