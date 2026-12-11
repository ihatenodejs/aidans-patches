// `backfill --mode run --attended-broker` is the one place a production OMP
// config may leave the fail-closed branch, so this file exercises provider
// selection with an accepting benchmark-gate stub. Real gate acceptance and
// refusal behavior are covered by backfill.test.ts and commands.test.ts.
import { afterEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createStorage } from './storage';
import type { CommandDeps, ControllerOptions } from './commands/shared';
import type {
  DiscoveryResult,
  PlannedTask,
  ReviewConfig,
  ReviewProvider,
  RunReport,
} from './types';

const FIXED_NOW = 1_700_000_000_000;
const roots: string[] = [];

let gateCalls = 0;
mock.module('./commands/run', () => ({
  assertBenchmarkGate: async () => {
    gateCalls += 1;
  },
  executeRun: async () => ({ result: {}, exitCode: 0 }),
  runCommand: async () => ({ result: {}, exitCode: 0 }),
}));

// A static import would evaluate the real command graph before the mock is
// registered; the dynamic import deliberately exercises this module boundary.
const { dispatch } = await import('./cli');

afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'insights-backfill-attended-'));
  roots.push(root);
  return root;
}

function configFor(root: string): ReviewConfig {
  return {
    schemaVersion: 1,
    datasetPath: join(root, 'insights'),
    manifestPath: join(root, 'insights/historical/backfill-manifest.json'),
    storagePath: join(root, 'state/review.sqlite'),
    provider: {
      kind: 'omp',
      roles: {
        extractor: { selector: 'test/extractor' },
        analyst: { selector: 'test/analyst' },
        reviewer: { selector: 'test/reviewer' },
      },
      workDir: join(root, 'work'),
    },
    limits: {
      concurrency: 2,
      maxTasksPerRun: 4,
      maxRequestsPerAttempt: 2,
      maxToolCallsPerAttempt: 2,
      maxInputTokensPerRequest: 1000,
      maxOutputTokensPerRequest: 500,
      maxCostUsdPerRun: null,
      maxRetriesPerTask: 1,
      wallTimeMsPerRun: 10_000,
      wallTimeMsPerAttempt: 1_000,
      reviewSampling: { rate: 0, seed: 'test-seed' },
    },
    benchmarkGate: null,
    apply: { allowedPaths: [] },
  };
}

function taskFixture(): PlannedTask {
  const key = `tk-${'a'.repeat(32)}`;
  return {
    identity: {
      packageName: 'com.alpha',
      version: '1.0.0',
      variant: null,
      reviewType: 'observation',
      classification: 'baseline',
      targetId: 'bf-com-alpha-1-0-0',
      predecessorTargetId: null,
      evidenceDigests: ['a'.repeat(64)],
      methodologyVersion: '1',
      registrySubsetDigest: 'b'.repeat(64),
      promptPolicyDigest: 'c'.repeat(64),
      schemaPolicyDigest: 'd'.repeat(64),
    },
    taskKey: { key, slug: `observation-com-alpha-1-0-0-${key.slice(3, 11)}` },
    dependencyKeys: [],
    unresolvedReasons: [],
    inputs: [],
  };
}

function discoveryResult(tasks: PlannedTask[]): DiscoveryResult {
  return { tasks, diagnostics: [], skipped: [] };
}

function report(accepted: number): RunReport {
  return {
    runId: 1,
    dryRun: false,
    dispatched: accepted,
    accepted,
    rejected: 0,
    failed: 0,
    blocked: 0,
    retried: 0,
    reviewsRequired: 0,
    budget: { reserved: 0, measured: 0, cap: null, costUnknown: false },
    wallTimeMs: 0,
    events: [],
  };
}

function provider(): ReviewProvider & { disposed: boolean } {
  const created = {
    kind: 'omp' as const,
    disposed: false,
    async run() {
      throw new Error('attended provider must not run in wiring tests');
    },
    async dispose() {
      created.disposed = true;
    },
  };
  return created;
}

interface Captured {
  out: string[];
  err: string[];
  attended: Array<{
    config: ReviewConfig;
    auth: { kind: string; authorizedAtIso: string };
  }>;
  controller: ControllerOptions | null;
}

function harness(
  root: string,
  options: { attended?: boolean; accepted?: number } = {},
): {
  deps: Partial<CommandDeps>;
  captured: Captured;
  provider: ReviewProvider & { disposed: boolean };
} {
  const config = configFor(root);
  const created = provider();
  const captured: Captured = {
    out: [],
    err: [],
    attended: [],
    controller: null,
  };
  const deps: Partial<CommandDeps> = {
    io: {
      out: (text) => captured.out.push(text),
      err: (text) => captured.err.push(text),
    },
    loadConfig: () => config,
    createStorage: () => {
      mkdirSync(dirname(config.storagePath), { recursive: true });
      return createStorage(config.storagePath);
    },
    discover: () => discoveryResult([taskFixture()]),
    runController: async (controller) => {
      captured.controller = controller;
      return report(options.accepted ?? 1);
    },
    createFakeProvider: () => {
      throw new Error('fake provider must not be selected for omp configs');
    },
    createAttendedBrokerProvider: async (attendedConfig, auth) => {
      captured.attended.push({ config: attendedConfig, auth });
      return created;
    },
    nowMs: () => FIXED_NOW,
  };
  return { deps, captured, provider: created };
}

function parseEnvelope(lines: string[]): {
  ok: boolean;
  result: { execution: Record<string, unknown> };
  error?: { kind: string; message: string };
} {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as {
    ok: boolean;
    result: { execution: Record<string, unknown> };
    error?: { kind: string; message: string };
  };
}

test('without --attended-broker the omp run still returns OMP_EXECUTION_BLOCKED', async () => {
  const root = tempRoot();
  const { deps, captured, provider } = harness(root);
  gateCalls = 0;
  const code = await dispatch(['backfill', '--mode', 'run'], deps);
  expect(code).toBe(3);
  expect(gateCalls).toBe(1);
  const envelope = parseEnvelope(captured.out);
  expect(envelope.result.execution).toEqual({
    provider: 'omp',
    status: 'blocked',
    code: 'OMP_EXECUTION_BLOCKED',
    message: expect.stringContaining('OMP'),
  });
  expect(captured.attended).toHaveLength(0);
  expect(captured.controller).toBeNull();
  expect(provider.disposed).toBe(false);
});

test('--attended-broker selects the injected provider and dispatches unattended-free', async () => {
  const root = tempRoot();
  const { deps, captured, provider } = harness(root, { accepted: 1 });
  gateCalls = 0;
  const code = await dispatch(
    ['backfill', '--mode', 'run', '--attended-broker'],
    deps,
  );
  expect(code).toBe(0);
  expect(gateCalls).toBe(1);
  const envelope = parseEnvelope(captured.out);
  expect(envelope.result.execution).toEqual({
    provider: 'omp',
    status: 'completed',
    code: null,
    message: null,
  });
  expect(captured.attended).toHaveLength(1);
  expect(captured.attended[0]!.auth).toEqual({
    kind: 'operator-attended-benchmark',
    authorizedAtIso: new Date(FIXED_NOW).toISOString(),
  });
  expect(captured.controller!.dryRun).toBe(false);
  expect(captured.controller!.provider).toBe(provider);
  expect(provider.disposed).toBe(true);
});
