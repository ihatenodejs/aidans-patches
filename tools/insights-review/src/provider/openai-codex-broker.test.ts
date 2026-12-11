// Offline proof for the OpenAI Codex broker policy.
//
// The shared broker server runs against a private Unix socket. The only
// upstream is an injected fake fetch; no provider URL, credential or network
// connection is used. The synthetic OAuth token exists only in this test.

import { afterAll, describe, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  startCodexBroker,
  type CodexBroker,
  type CodexBrokerFetch,
} from './openai-codex-broker';
import { CODEX_UPSTREAM_URL } from './broker-provider-policy';

const root = mkdtempSync(join(tmpdir(), 'insights-codex-broker-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const accessToken = 'synthetic-codex-access-token';
const accountId = 'synthetic-account-id';
const model = 'gpt-6.1-terra';
const body = JSON.stringify({
  model,
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
  stream: true,
  prompt_cache_key: 'cache-key',
  client_metadata: { session_id: 'session-id' },
  service_tier: 'priority',
});

const workerHeaders = {
  'content-type': 'application/json',
  accept: 'text/event-stream',
  'user-agent': 'omp/19.2.1',
  originator: 'omp',
  version: '0.172.0',
  'x-codex-routing-hint': `model=${model}`,
  'session-id': 'session-id',
  'x-codex-turn-state': 'turn-state',
  'x-models-etag': 'models-etag',
};

async function withBroker(
  fetch: CodexBrokerFetch,
  run: (broker: CodexBroker) => Promise<void>,
  signal?: AbortSignal,
  maxRequests?: number,
): Promise<void> {
  const parentDirectory = mkdtempSync(join(realpathSync(tmpdir()), 'cb-'));
  try {
    const broker = await startCodexBroker({
      model,
      accessToken,
      accountId,
      fetch,
      parentDirectory,
      upstreamIdleTimeoutMs: null,
      ...(signal === undefined ? {} : { signal }),
      ...(maxRequests === undefined ? {} : { maxRequests }),
    });
    try {
      await run(broker);
    } finally {
      await broker.close();
    }
  } finally {
    rmSync(parentDirectory, { recursive: true, force: true });
  }
}

function send(
  socketPath: string,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
  } = {},
): Promise<{
  status: number | undefined;
  body: string;
  headers: Record<string, unknown>;
}> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number | undefined;
    body: string;
    headers: Record<string, unknown>;
  }>();
  const req = httpRequest(
    {
      socketPath,
      method: options.method ?? 'POST',
      path: options.path ?? '/codex/responses',
      headers: { ...workerHeaders, ...options.headers },
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString(),
          headers: res.headers,
        }),
      );
    },
  );
  req.on('error', reject);
  req.end(options.body ?? body);
  return promise;
}

describe('OpenAI Codex broker', () => {
  test('pins the upstream and injects OAuth headers while forwarding turn metadata', async () => {
    const encoder = new TextEncoder();
    const fake: CodexBrokerFetch = async (input, init) => {
      expect(input).toBe(CODEX_UPSTREAM_URL);
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('manual');
      expect((init as RequestInit & { timeout?: boolean }).timeout).toBe(false);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(headers.get('chatgpt-account-id')).toBe(accountId);
      expect(headers.get('originator')).toBe('omp');
      expect(headers.get('version')).toBe('0.172.0');
      expect(headers.get('user-agent')).toBe('omp/19.2.1');
      expect(headers.get('x-codex-routing-hint')).toBe(
        `model=${model};tier=priority`,
      );
      expect(headers.get('session-id')).toBe('session-id');
      expect(headers.get('x-codex-turn-state')).toBe('turn-state');
      expect(headers.get('x-models-etag')).toBe('models-etag');
      expect(headers.get('x-oai-attestation')).toBeNull();
      expect(headers.get('x-openai-internal-codex-residency')).toBeNull();
      const parsed = JSON.parse(init?.body as string);
      expect(parsed.model).toBe(model);
      expect(parsed.stream).toBe(true);
      expect(parsed.metadata).toBeUndefined();
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('event: response.completed\n'));
            controller.enqueue(
              encoder.encode('data: {"type":"response.completed"}\n\n'),
            );
            controller.close();
          },
        }),
        {
          status: 201,
          headers: {
            'content-type': 'text/event-stream',
            'x-codex-turn-state': 'next-turn',
            'x-models-etag': 'next-etag',
            'retry-after': '13',
            'set-cookie': `secret=${accessToken}`,
            'x-secret': accessToken,
          },
        },
      );
    };
    await withBroker(fake, async ({ socketPath }) => {
      const result = await send(socketPath, {
        headers: { 'x-codex-routing-hint': 'model=forged-model' },
      });
      expect(result.status).toBe(201);
      expect(result.body).toContain('response.completed');
      expect(result.headers['content-type']).toBe('text/event-stream');
      expect(result.headers['x-codex-turn-state']).toBe('next-turn');
      expect(result.headers['x-models-etag']).toBe('next-etag');
      expect(result.headers['set-cookie']).toBeUndefined();
      expect(result.headers['retry-after']).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(accessToken);

      // The real worker transport drops the sentinel; the broker also accepts
      // exactly `Bearer N/A` if a caller forwards it.
      const sentinel = await send(socketPath, {
        headers: { authorization: 'Bearer N/A' },
      });
      expect(sentinel.status).toBe(201);
    });
  });

  test('refuses wrong routes, credentials, identities, bodies and caps before fetch', async () => {
    let calls = 0;
    const fake: CodexBrokerFetch = async () => {
      calls++;
      return new Response('unexpected');
    };
    await withBroker(fake, async ({ socketPath }) => {
      const cases: Array<NonNullable<Parameters<typeof send>[1]>> = [
        { path: '/v1/chat/completions' },
        { path: '/codex/responses?url=https://example.test/' },
        { method: 'GET' },
        { headers: { authorization: 'Bearer synthetic-secret' } },
        {
          headers: {
            authorization: 'Bearer N/A',
            'chatgpt-account-id': 'forged',
          },
        },
        {
          headers: {
            authorization: 'Bearer N/A',
            'x-oai-attestation': 'forged',
          },
        },
        {
          headers: {
            authorization: 'Bearer N/A',
            'x-openai-internal-codex-residency': 'eu',
          },
        },
        { headers: { authorization: 'Bearer N/A', cookie: 'a=b' } },
        { headers: { authorization: 'Bearer N/A', 'x-api-key': 'forged' } },
        { headers: { authorization: 'Bearer N/A', originator: 'codex' } },
        { headers: { authorization: 'Bearer N/A', version: '0.168.0' } },
        { headers: { authorization: 'Bearer N/A', 'user-agent': 'python/1' } },
        {
          headers: {
            authorization: 'Bearer N/A',
            'x-forwarded-host': 'example.test',
          },
        },
        {
          headers: {
            authorization: 'Bearer N/A',
            'content-type': 'text/plain',
          },
        },
        {
          body: JSON.stringify({
            model: 'other-model',
            input: [],
            stream: true,
          }),
        },
        { body: JSON.stringify({ model, input: [], stream: false }) },
        {
          body: JSON.stringify({
            model,
            input: [],
            stream: true,
            max_output_tokens: 1,
          }),
        },
        {
          body: JSON.stringify({
            model,
            input: [],
            stream: true,
            max_completion_tokens: 1,
          }),
        },
        {
          body: JSON.stringify({
            model,
            input: [],
            stream: true,
            temperature: 0.1,
          }),
        },
        {
          body: JSON.stringify({ model, input: [], stream: true, top_p: 0.9 }),
        },
        {
          body: JSON.stringify({
            model,
            input: [],
            stream: true,
            metadata: { call_source: 'vibe_code' },
          }),
        },
        { body: JSON.stringify({ model, stream: true }) },
        { body: '{' },
        { body: new Uint8Array([0xff, 0xfe]) },
        { body: '[]' },
        { body: 'x'.repeat(8 * 1024 * 1024 + 1) },
      ];
      for (const input of cases) {
        const result = await send(socketPath, input);
        expect(result.status).toBeGreaterThanOrEqual(400);
        expect(result.body).not.toContain('synthetic-secret');
        expect(result.body).not.toContain(accessToken);
      }
      expect(calls).toBe(0);
    });
  });

  test('does not follow redirects or disclose upstream error bodies', async () => {
    for (const fake of [
      (async () =>
        new Response('redirect-body', {
          status: 302,
          headers: { location: 'https://example.test/' },
        })) as CodexBrokerFetch,
      (async () =>
        new Response(`provider error ${accessToken}`, {
          status: 429,
          headers: {
            'retry-after': '17',
            'set-cookie': `secret=${accessToken}`,
            'x-secret': accessToken,
          },
        })) as CodexBrokerFetch,
      (async () => {
        throw new Error(`failure ${accessToken}`);
      }) as CodexBrokerFetch,
    ]) {
      await withBroker(fake, async ({ socketPath }) => {
        const result = await send(socketPath);
        expect(result.status).toBe(result.status === 429 ? 429 : 502);
        expect(result.body).not.toContain('redirect-body');
        expect(result.body).not.toContain('provider error');
        expect(JSON.stringify(result)).not.toContain(accessToken);
        expect(result.headers['set-cookie']).toBeUndefined();
        if (result.status === 429) {
          expect(result.headers['retry-after']).toBe('17');
        } else {
          expect(result.headers.location).toBeUndefined();
        }
      });
    }
  });

  test('enforces the broker request budget', async () => {
    let calls = 0;
    const fake: CodexBrokerFetch = async () => {
      calls++;
      return new Response('ok', {
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    await withBroker(
      fake,
      async ({ socketPath }) => {
        expect((await send(socketPath)).status).toBe(200);
        expect(calls).toBe(1);
        const second = await send(socketPath);
        expect(second.status).toBe(429);
        expect(second.body).not.toContain(accessToken);
        expect(calls).toBe(1);
      },
      undefined,
      1,
    );
  });

  test('cancellation cancels an active upstream and refuses new requests', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const fake: CodexBrokerFetch = async (_input, init) => {
      const pending = Promise.withResolvers<Response>();
      init?.signal?.addEventListener(
        'abort',
        () => {
          cancelled.resolve();
          pending.reject(new Error('cancelled'));
        },
        { once: true },
      );
      started.resolve();
      return pending.promise;
    };
    await withBroker(
      fake,
      async ({ socketPath }) => {
        const result = send(socketPath).catch(() => null);
        await started.promise;
        controller.abort();
        await cancelled.promise;
        await result;
        expect((await send(socketPath)).status).toBe(503);
      },
      controller.signal,
    );
  });
});
