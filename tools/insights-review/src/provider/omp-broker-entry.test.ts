import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BROKER_ENTRY_JOB_FILE,
  BROKER_ENTRY_MAX_JOB_BYTES,
  BROKER_ENTRY_RESULT_FILE,
  runBrokerEntry,
} from './omp-broker-entry';

const root = mkdtempSync(join(tmpdir(), 'insights-broker-entry-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function jobDir(): string {
  return mkdtempSync(join(root, 'job-'));
}

describe('broker worker entry', () => {
  test('missing job.json yields one atomic failed result and no temp files', async () => {
    const dir = jobDir();
    const outcome = await runBrokerEntry(dir);
    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.terminal).toBe(false);
    expect(outcome.result.rawOutput).toBeNull();
    expect(outcome.result.usage.requests).toBe(0);
    expect(outcome.result.usage.costUnknown).toBe(true);
    const result = JSON.parse(
      readFileSync(join(dir, BROKER_ENTRY_RESULT_FILE), 'utf8'),
    ) as { status: string; error: string };
    expect(result.status).toBe('failed');
    expect(result.error).toBe('worker job is unreadable or invalid');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
      [],
    );
  });

  test('oversized job.json is refused before parsing', async () => {
    const dir = jobDir();
    writeFileSync(
      join(dir, BROKER_ENTRY_JOB_FILE),
      'x'.repeat(BROKER_ENTRY_MAX_JOB_BYTES + 1),
    );
    const outcome = await runBrokerEntry(dir);
    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.error).toBe('worker job is unreadable or invalid');
    expect(existsSync(join(dir, BROKER_ENTRY_RESULT_FILE))).toBe(true);
  });

  test('symlinked job.json is refused', async () => {
    const dir = jobDir();
    const outside = join(root, `outside-${crypto.randomUUID()}.json`);
    writeFileSync(outside, JSON.stringify({ attended: true }));
    symlinkSync(outside, join(dir, BROKER_ENTRY_JOB_FILE));
    const outcome = await runBrokerEntry(dir);
    expect(outcome.result.status).toBe('failed');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
      [],
    );
  });

  test('an unattended or malformed job is refused before any SDK session', async () => {
    const cases = [
      { attended: false },
      {
        attended: true,
        socketPath: '',
        model: { provider: 'mistral', id: 'm' },
        selector: 'mistral/m:off',
        request: {},
      },
      {
        attended: true,
        socketPath: '/tmp/broker.sock',
        model: { provider: 'other', id: 'm' },
        selector: 'other/m:off',
        request: {},
      },
      {
        attended: true,
        socketPath: '/tmp/broker.sock',
        model: { provider: 'mistral', id: 'm' },
        selector: '',
        request: {},
      },
    ];
    for (const job of cases) {
      const dir = jobDir();
      writeFileSync(join(dir, BROKER_ENTRY_JOB_FILE), JSON.stringify(job));
      const outcome = await runBrokerEntry(dir);
      expect(outcome.result.status).toBe('failed');
      expect(outcome.result.rawOutput).toBeNull();
    }
  });
});

function codexJob(overrides: Record<string, unknown> = {}): {
  dir: string;
  job: Record<string, unknown>;
} {
  const dir = jobDir();
  return {
    dir,
    job: {
      attended: true,
      socketPath: join(dir, 'missing.sock'),
      model: {
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        id: 'gpt-6.1-terra',
        name: 'GPT-6.1 Terra',
      },
      selector: 'openai-codex/gpt-6.1-terra:medium',
      codexClientVersion: '0.172.0',
      request: {
        taskKey: 'task',
        role: 'extractor',
        instructions: 'Review.',
        envelope: {
          packetId: 'packet',
          taskKey: 'task',
          packetJson: 'not-json',
        },
        outputSchemaDescription: 'Return a WorkerOutput.',
        limits: {
          maxRequests: 1,
          maxToolCalls: 1,
          maxOutputTokens: null,
          wallTimeMs: 1_000,
        },
      },
      ...overrides,
    },
  };
}

describe('broker worker entry Codex identity', () => {
  test('accepts the fixed openai-codex/openai-codex-responses pair', async () => {
    const { dir, job } = codexJob();
    writeFileSync(join(dir, BROKER_ENTRY_JOB_FILE), JSON.stringify(job));
    const outcome = await runBrokerEntry(dir);
    expect(outcome.result.status).toBe('failed');
    // Validation passed; the worker rejected the malformed packet.
    expect(outcome.result.error).toBe('evidence packet JSON is unreadable');
  });

  test('rejects forged model fields and mismatched identities', async () => {
    const forged: Array<Record<string, unknown>> = [
      { headers: { authorization: 'Bearer forged' } },
      { apiKey: 'forged' },
      { authHeader: 'forged' },
      { baseUrl: 'https://example.test/' },
      { transport: 'pi-native' },
      {
        remoteCompaction: {
          enabled: true,
          api: 'openai-codex-responses',
          v2StreamingEnabled: true,
        },
      },
      { provider: 'other' },
      { provider: 'mistral', api: 'openai-codex-responses' },
      { provider: 'openai-codex', api: 'openai-completions' },
      { provider: 'mistral', id: 'm', api: 'openai-completions' },
      { id: 'gpt-6.1-terra\r\nX-Injected: value' },
      {
        accountAccess: {
          '00000000-0000-0000-0000-000000000000': {},
        },
      },
      {
        compat: {
          extraBody: { max_tokens: 1, messages: [] },
        },
      },
      {
        compat: {
          whenThinking: {
            extraBody: { max_tokens: 1 },
          },
        },
      },
    ];
    for (const overrides of forged) {
      const { dir, job } = codexJob();
      const model = { ...(job.model as Record<string, unknown>), ...overrides };
      writeFileSync(
        join(dir, BROKER_ENTRY_JOB_FILE),
        JSON.stringify({ ...job, model }),
      );
      const outcome = await runBrokerEntry(dir);
      expect(outcome.result.status).toBe('failed');
      expect(outcome.result.error).toBe('worker job is unreadable or invalid');
    }
  });

  test('rejects missing, wrong and mistral-only client versions and selectors', async () => {
    const cases: Array<Record<string, unknown>> = [
      { codexClientVersion: undefined },
      { codexClientVersion: '0.168.0' },
      { codexClientVersion: 'not-semver' },
      { selector: 'openai-codex/gpt-other:medium' },
      { selector: 'openai-codex/gpt-6.1-terra' },
    ];
    for (const overrides of cases) {
      const { dir, job } = codexJob();
      writeFileSync(
        join(dir, BROKER_ENTRY_JOB_FILE),
        JSON.stringify({ ...job, ...overrides }),
      );
      const outcome = await runBrokerEntry(dir);
      expect(outcome.result.status).toBe('failed');
      expect(outcome.result.error).toBe('worker job is unreadable or invalid');
    }
  });

  test('rejects a Codex client version on a Mistral job', async () => {
    const dir = jobDir();
    writeFileSync(
      join(dir, BROKER_ENTRY_JOB_FILE),
      JSON.stringify({
        attended: true,
        socketPath: '/tmp/broker.sock',
        model: { provider: 'mistral', api: 'openai-completions', id: 'm' },
        selector: 'mistral/m:off',
        request: {},
        codexClientVersion: '0.172.0',
      }),
    );
    const outcome = await runBrokerEntry(dir);
    expect(outcome.result.status).toBe('failed');
    expect(outcome.result.error).toBe('worker job is unreadable or invalid');
  });
});
