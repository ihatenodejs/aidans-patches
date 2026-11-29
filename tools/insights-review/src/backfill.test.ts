import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildBackfillPlan,
  buildBackfillReport,
  inventoryFailureCodes,
} from './backfill';
import type { BackfillBatchDocument, BackfillReportDocument } from './backfill';
import { dispatch } from './cli';
import type { CommandDeps, ControllerOptions } from './commands/shared';
import type { BackfillRunDocument } from './commands/backfill';
import { canonicalJson } from './publisher';
import { createStorage } from './storage';
import type { InsightsStorage } from './storage';
import type {
  DiscoveryRequest,
  DiscoveryResult,
  PlannedTask,
  ReviewConfig,
  ReviewProvider,
  RunReport,
  TaskClassification,
  TaskInput,
  TaskState,
} from './types';

const FIXED_NOW = 1_700_000_000_000;
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'insights-backfill-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    rmSync(root, { recursive: true, force: true });
  }
});

function configFor(root: string): ReviewConfig {
  return {
    schemaVersion: 1,
    datasetPath: join(root, 'insights'),
    manifestPath: join(root, 'insights/historical/backfill-manifest.json'),
    storagePath: join(root, 'state/review.sqlite'),
    provider: {
      kind: 'fake',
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

interface TaskOptions {
  version?: string;
  unresolvedReasons?: string[];
  targetId?: string;
  inputs?: TaskInput[];
  predecessorTaskKey?: string;
}

function taskFixture(
  packageName: string,
  classification: TaskClassification,
  keyChar: string,
  options: TaskOptions = {},
): PlannedTask {
  const version = options.version ?? '1.0.0';
  const key = `tk-${keyChar.repeat(32).slice(0, 32)}`;
  const targetId =
    options.targetId ??
    `bf-${packageName.toLowerCase().replaceAll('.', '-')}-${version.replaceAll('.', '-')}`;
  return {
    identity: {
      packageName,
      version,
      variant: null,
      reviewType:
        classification === 'independent-verification'
          ? 'independent-review'
          : 'observation',
      classification,
      targetId,
      predecessorTargetId:
        classification === 'version-transition' ? 'bf-predecessor' : null,
      ...(options.predecessorTaskKey !== undefined
        ? { predecessorTaskKey: options.predecessorTaskKey }
        : {}),
      evidenceDigests: [keyChar.repeat(64).slice(0, 64)],
      methodologyVersion: '1',
      registrySubsetDigest: 'b'.repeat(64),
      promptPolicyDigest: 'c'.repeat(64),
      schemaPolicyDigest: 'd'.repeat(64),
    },
    taskKey: {
      key,
      slug: `observation-${packageName.toLowerCase().replaceAll('.', '-')}-${version.replaceAll('.', '-')}-${key.slice(3, 11)}`,
    },
    dependencyKeys: [],
    unresolvedReasons: options.unresolvedReasons ?? [],
    inputs: options.inputs ?? [],
  };
}

function targetClasses(
  entries: Array<[PlannedTask, string]>,
): Map<string, string> {
  return new Map(
    entries.map(([task, value]) => [task.identity.targetId, value]),
  );
}

function artifactInput(packageName: string, version: string): TaskInput {
  return {
    kind: 'artifact-evidence',
    path: `${packageName}/${version}.json`,
    revision: null,
    sha256: 'a'.repeat(64),
  };
}

function discoveryResult(
  tasks: PlannedTask[],
  skipped: Array<{ targetId: string; reason: string }> = [],
  diagnostics: Array<{ code: string; detail: string }> = [],
): DiscoveryResult {
  return { tasks, diagnostics, skipped };
}

function emptyReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    runId: 1,
    dryRun: false,
    dispatched: 0,
    accepted: 0,
    rejected: 0,
    failed: 0,
    blocked: 0,
    retried: 0,
    reviewsRequired: 0,
    budget: { reserved: 0, measured: 0, cap: null, costUnknown: false },
    wallTimeMs: 0,
    events: [],
    ...overrides,
  };
}

function fakeProvider(): ReviewProvider & { disposed: boolean } {
  const provider = {
    kind: 'fake' as const,
    disposed: false,
    async run() {
      throw new Error('fake provider must not run in backfill wiring tests');
    },
    async dispose() {
      provider.disposed = true;
    },
  };
  return provider;
}

function storageFor(config: ReviewConfig): InsightsStorage {
  mkdirSync(dirname(config.storagePath), { recursive: true });
  return createStorage(config.storagePath);
}

interface Captured {
  out: string[];
  err: string[];
}

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err };
}

interface HarnessOptions {
  config?: ReviewConfig;
  discovery?: DiscoveryResult;
  controller?: CommandDeps['runController'];
  provider?: ReviewProvider & { disposed?: boolean };
  storage?: InsightsStorage;
  onDiscover?: (request: DiscoveryRequest) => void;
}

function overrides(
  root: string,
  options: HarnessOptions = {},
): Partial<CommandDeps> & Captured & { io: CommandDeps['io'] } {
  const captured = capture();
  const config = options.config ?? configFor(root);
  return {
    ...captured,
    io: {
      out: (text) => captured.out.push(text),
      err: (text) => captured.err.push(text),
    },
    loadConfig: () => config,
    createStorage: () => options.storage ?? storageFor(config),
    discover: (request) => {
      options.onDiscover?.(request);
      return options.discovery ?? discoveryResult([]);
    },
    runController: options.controller ?? (async () => emptyReport()),
    createFakeProvider: () => options.provider ?? fakeProvider(),
    nowMs: () => FIXED_NOW,
  };
}

async function runBackfill(
  root: string,
  argv: string[],
  options: HarnessOptions = {},
) {
  const deps = overrides(root, options);
  const code = await dispatch(['backfill', ...argv], deps);
  return { code, ...deps };
}

function parseEnvelope(lines: string[]): {
  command: string;
  ok: boolean;
  result: unknown;
} {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as {
    command: string;
    ok: boolean;
    result: unknown;
  };
}

describe('backfill plan', () => {
  test('is byte-deterministic across input order and repeated CLI runs', async () => {
    const root = tempRoot();
    const tasks = [
      taskFixture('com.beta', 'baseline', 'a'),
      taskFixture('com.alpha', 'version-transition', 'b'),
      taskFixture('com.alpha', 'baseline', 'c'),
    ];
    const first = canonicalJson(buildBackfillPlan(tasks));
    const second = canonicalJson(buildBackfillPlan([...tasks].reverse()));
    expect(second).toBe(first);

    const jsonPath = join(root, 'plan.json');
    const outDir = join(root, 'out');
    const firstRun = await runBackfill(
      root,
      ['--mode', 'plan', '--json', jsonPath, '--out', outDir],
      { discovery: discoveryResult(tasks) },
    );
    const secondRun = await runBackfill(
      root,
      ['--mode', 'plan', '--json', jsonPath, '--out', outDir],
      { discovery: discoveryResult([...tasks].reverse()) },
    );
    expect(secondRun.out[0]).toBe(firstRun.out[0]);
    expect(firstRun.code).toBe(0);
    const result = parseEnvelope(firstRun.out).result as BackfillBatchDocument;
    expect(readFileSync(jsonPath, 'utf8')).toBe(canonicalJson(result));
    expect(readFileSync(join(outDir, 'plan.json'), 'utf8')).toBe(
      canonicalJson(result),
    );
  });

  test('orders globally by manifest target classification before grouping', () => {
    const alphaCurrent = taskFixture('com.alpha', 'baseline', 'a', {
      version: '1.0.0',
    });
    const alphaTransition = taskFixture(
      'com.alpha',
      'version-transition',
      'b',
      {
        version: '2.0.0',
      },
    );
    const beta = taskFixture('com.beta', 'baseline', 'c', {
      version: '1.0.0',
    });
    const gamma = taskFixture('com.gamma', 'correction', 'd', {
      version: '1.0.0',
    });
    const document = buildBackfillPlan(
      [beta, alphaTransition, alphaCurrent, gamma],
      {
        targetClassifications: targetClasses([
          [alphaCurrent, 'current'],
          [alphaTransition, 'historical'],
          [beta, 'historical'],
          [gamma, 'current'],
        ]),
      },
    );
    expect(document.batches.map((batch) => batch.packageName)).toEqual([
      'com.alpha',
      'com.gamma',
      'com.beta',
    ]);
    expect(document.batches.map((batch) => batch.priority)).toEqual([0, 0, 2]);
    expect(document.batches[0]!.taskKeys).toEqual([
      alphaCurrent.taskKey.key,
      alphaTransition.taskKey.key,
    ]);
    expect(document.batches[0]!.classifications).toEqual([
      'baseline',
      'version-transition',
    ]);
    expect(document.totals).toEqual({
      batches: 3,
      tasks: 4,
      blocked: 0,
      skipped: 0,
      deferred: 0,
    });
  });

  test('an early app transition cannot consume the cap ahead of current work', () => {
    const alphaTransition = taskFixture(
      'com.alpha',
      'version-transition',
      'a',
      {
        version: '2.0.0',
      },
    );
    const betaCurrent = taskFixture('com.beta', 'baseline', 'b', {
      version: '1.0.0',
    });
    const document = buildBackfillPlan([alphaTransition, betaCurrent], {
      maxTasks: 1,
      targetClassifications: targetClasses([
        [alphaTransition, 'historical'],
        [betaCurrent, 'current'],
      ]),
    });
    expect(document.batches).toHaveLength(1);
    expect(document.batches[0]!.packageName).toBe('com.beta');
    expect(document.batches[0]!.taskKeys).toEqual([betaCurrent.taskKey.key]);
    expect(document.gaps).toHaveLength(1);
    expect(document.gaps[0]).toMatchObject({
      packageName: 'com.alpha',
      taskKey: alphaTransition.taskKey.key,
      reasons: ['deferred:max-tasks'],
    });
    expect(document.totals).toMatchObject({
      tasks: 1,
      skipped: 1,
      deferred: 1,
    });
  });

  test('skips blocked and rejected keys while retrying failed work', () => {
    const blocked = taskFixture('com.alpha', 'baseline', 'a', {
      version: '0.9.0',
      unresolvedReasons: [
        'DISCOVERY_EVIDENCE_NONE',
        'DISCOVERY_EVIDENCE_PARTIAL',
      ],
    });
    const rejected = taskFixture('com.alpha', 'baseline', 'b', {
      version: '1.0.0',
    });
    const failed = taskFixture('com.alpha', 'baseline', 'c', {
      version: '2.0.0',
    });
    const accepted = taskFixture('com.alpha', 'baseline', 'd', {
      version: '3.0.0',
    });
    const ready = taskFixture('com.alpha', 'baseline', 'e', {
      version: '4.0.0',
    });
    const all = [blocked, rejected, failed, accepted, ready];
    const document = buildBackfillPlan(all, {
      acceptedKeys: [accepted.taskKey.key],
      ledgerStates: new Map([
        [rejected.taskKey.key, 'completed-rejected'],
        [failed.taskKey.key, 'failed'],
        [accepted.taskKey.key, 'completed-accepted'],
      ]),
      maxTasks: 10,
      targetClassifications: targetClasses(
        all.map((task) => [task, 'current']),
      ),
    });
    expect(document.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      failed.taskKey.key,
      ready.taskKey.key,
    ]);
    const gapKeys = document.gaps.map((gap) => gap.taskKey);
    expect(gapKeys).toEqual([blocked.taskKey.key, rejected.taskKey.key]);
    expect(document.gaps[0]!.reasons).toEqual([
      'DISCOVERY_EVIDENCE_NONE',
      'DISCOVERY_EVIDENCE_PARTIAL',
    ]);
    expect(document.gaps[1]!.reasons).toEqual(['state:completed-rejected']);
    expect(document.totals).toEqual({
      batches: 1,
      tasks: 2,
      blocked: 1,
      skipped: 2,
      deferred: 0,
    });
  });

  test('retries a failed task while a rejected dependency satisfies its dependant', () => {
    const failed = taskFixture('com.alpha', 'baseline', 'a', {
      version: '0.9.0',
    });
    const rejected = taskFixture('com.alpha', 'baseline', 'b', {
      version: '1.0.0',
    });
    const transition = taskFixture('com.alpha', 'version-transition', 'c', {
      version: '2.0.0',
    });
    transition.dependencyKeys = [rejected.taskKey.key];
    const all = [failed, rejected, transition];
    const document = buildBackfillPlan(all, {
      ledgerStates: new Map([
        [failed.taskKey.key, 'failed'],
        [rejected.taskKey.key, 'completed-rejected'],
      ]),
      maxTasks: 2,
      targetClassifications: targetClasses([
        [failed, 'historical'],
        [rejected, 'historical'],
        [transition, 'historical'],
      ]),
    });
    expect(document.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      failed.taskKey.key,
      transition.taskKey.key,
    ]);
    expect(document.gaps.map((gap) => [gap.taskKey, gap.reasons])).toEqual([
      [rejected.taskKey.key, ['state:completed-rejected']],
    ]);
    expect(document.totals).toMatchObject({ tasks: 2, skipped: 1 });
  });

  test('a failed task is selected again on the next run', () => {
    const failed = taskFixture('com.alpha', 'baseline', 'a', {
      version: '1.0.0',
    });
    const document = buildBackfillPlan([failed], {
      ledgerStates: new Map([[failed.taskKey.key, 'failed']]),
      maxTasks: 1,
    });
    expect(document.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      failed.taskKey.key,
    ]);
    expect(document.gaps).toEqual([]);
  });

  test('keeps dependency closure intact under the cap', () => {
    const predecessor = taskFixture('com.alpha', 'baseline', 'a', {
      version: '1.0.0',
    });
    const transition = taskFixture('com.alpha', 'version-transition', 'b', {
      version: '2.0.0',
    });
    transition.dependencyKeys = [predecessor.taskKey.key];
    const document = buildBackfillPlan([transition, predecessor], {
      maxTasks: 1,
      targetClassifications: targetClasses([
        [predecessor, 'historical'],
        [transition, 'historical'],
      ]),
    });
    expect(document.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      predecessor.taskKey.key,
    ]);
    expect(document.gaps.map((gap) => [gap.taskKey, gap.reasons])).toEqual([
      [transition.taskKey.key, ['deferred:max-tasks']],
    ]);
    expect(document.totals.deferred).toBe(1);
  });

  test('advances past a blocked prefix to a different ready task', () => {
    const blocked = taskFixture('com.alpha', 'baseline', 'a', {
      version: '0.9.0',
      unresolvedReasons: ['DISCOVERY_EVIDENCE_NONE'],
    });
    const firstReady = taskFixture('com.alpha', 'baseline', 'b', {
      version: '1.0.0',
    });
    const secondReady = taskFixture('com.alpha', 'baseline', 'c', {
      version: '2.0.0',
    });
    const classification = targetClasses([
      [blocked, 'current'],
      [firstReady, 'current'],
      [secondReady, 'current'],
    ]);
    const first = buildBackfillPlan([blocked, firstReady, secondReady], {
      maxTasks: 1,
      targetClassifications: classification,
    });
    expect(first.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      firstReady.taskKey.key,
    ]);
    const second = buildBackfillPlan([blocked, firstReady, secondReady], {
      maxTasks: 1,
      acceptedKeys: [firstReady.taskKey.key],
      targetClassifications: classification,
    });
    expect(second.batches.flatMap((batch) => batch.taskKeys)).toEqual([
      secondReady.taskKey.key,
    ]);
    expect(second.gaps.map((gap) => gap.taskKey)).toContain(
      blocked.taskKey.key,
    );
  });
});

describe('backfill report', () => {
  test('derives per-app counts and gaps from the ledger', () => {
    const root = tempRoot();
    const config = configFor(root);
    const storage = storageFor(config);
    try {
      const accepted = taskFixture('com.alpha', 'baseline', 'a');
      const pending = taskFixture('com.alpha', 'baseline', 'b');
      const failed = taskFixture('com.alpha', 'baseline', 'c');
      const blocked = taskFixture('com.alpha', 'version-transition', 'd', {
        unresolvedReasons: ['DISCOVERY_EVIDENCE_AVAILABILITY_UNKNOWN'],
      });
      const stale = taskFixture('com.alpha', 'baseline', 'e');
      const seeded: Array<[PlannedTask, TaskState]> = [
        [accepted, 'completed-accepted'],
        [pending, 'pending'],
        [failed, 'failed'],
        [blocked, 'blocked'],
        [stale, 'pending'],
      ];
      for (const [task, state] of seeded) storage.upsertTask(task, state);
      storage.registerTarget({
        packageName: 'com.alpha',
        version: accepted.identity.version,
        variant: null,
        classification: 'baseline',
        targetId: accepted.identity.targetId,
      });

      const beta = taskFixture('com.beta', 'baseline', 'f');
      const document = buildBackfillReport({
        discovery: discoveryResult(
          [pending, failed, blocked, beta],
          [{ targetId: accepted.identity.targetId, reason: 'up-to-date' }],
        ),
        ledger: storage.exportLedger(),
        usage: storage.summary().usage,
        config,
        apps: [],
        maxTasks: 4,
        configPath: 'test-config.json',
      });

      expect(document.kind).toBe('insights-backfill-report');
      expect(document.apps.map((app) => app.packageName)).toEqual([
        'com.alpha',
        'com.beta',
      ]);
      expect(document.apps[0]!.counts).toEqual({
        discovered: 3,
        accepted: 1,
        stale: 1,
        blocked: 1,
        failed: 1,
        unresolved: 1,
        skipped: 1,
      });
      expect(document.apps[1]!.counts).toEqual({
        discovered: 1,
        accepted: 0,
        stale: 0,
        blocked: 0,
        failed: 0,
        unresolved: 0,
        skipped: 0,
      });
      expect(document.totals).toEqual({
        apps: 2,
        discovered: 4,
        accepted: 1,
        stale: 1,
        blocked: 1,
        failed: 1,
        unresolved: 1,
        skipped: 1,
        gaps: 5,
        unattributedSkipped: 0,
      });
      expect(document.diagnostics).toEqual([]);
      expect(document.skipped).toEqual([
        { targetId: accepted.identity.targetId, reason: 'up-to-date' },
      ]);
      expect(document.inventoryStatus).toBe('ok');
      expect(document.apps[0]!.evidenceScope).toBe('historical-documented');
      expect(
        document.apps[0]!.gaps.map((gap) => [
          gap.packageName,
          gap.taskKey,
          gap.state,
          gap.reasons,
          gap.evidenceScope,
        ]),
      ).toEqual([
        [
          'com.alpha',
          pending.taskKey.key,
          'pending',
          ['state:pending'],
          'historical-documented',
        ],
        [
          'com.alpha',
          failed.taskKey.key,
          'failed',
          ['state:failed'],
          'historical-documented',
        ],
        [
          'com.alpha',
          blocked.taskKey.key,
          'blocked',
          ['DISCOVERY_EVIDENCE_AVAILABILITY_UNKNOWN', 'state:blocked'],
          'historical-documented',
        ],
        [
          'com.alpha',
          stale.taskKey.key,
          'pending',
          ['stale-task-key', 'state:pending'],
          'historical-documented',
        ],
      ]);
      expect(document.budget).toEqual({
        maxTasksPerRun: 4,
        maxCostUsdPerRun: null,
        costUnknown: true,
        usage: {
          totalTokens: 0,
          requests: 0,
          costUsd: null,
          costUnknownCount: 0,
        },
      });
      expect(document.resume).toEqual({
        command:
          'bun run src/cli.ts backfill --config test-config.json --mode run --max-tasks 4 --app com.alpha --app com.beta',
        apps: ['com.alpha', 'com.beta'],
        maxTasks: 4,
      });
    } finally {
      storage.close();
    }
  });

  test('marks artifact-backed gaps separately from documented history', () => {
    const root = tempRoot();
    const config = configFor(root);
    const blocked = taskFixture('com.alpha', 'baseline', 'a', {
      unresolvedReasons: ['DISCOVERY_EVIDENCE_NONE'],
      inputs: [artifactInput('com.alpha', '1.0.0')],
    });
    const document = buildBackfillReport({
      discovery: discoveryResult([blocked]),
      ledger: { schemaVersion: 1, targets: [], tasks: [] },
      usage: {
        totalTokens: 0,
        requests: 0,
        costUsd: null,
        costUnknownCount: 0,
      },
      config,
      maxTasks: 4,
      configPath: 'config.json',
    });
    expect(document.apps[0]!.evidenceScope).toBe('artifact-evidence');
    expect(document.apps[0]!.gaps[0]!.evidenceScope).toBe('artifact-evidence');
    expect(document.totals.unresolved).toBe(1);
    expect(document.apps[0]!.gaps[0]!.reasons).toEqual([
      'DISCOVERY_EVIDENCE_NONE',
      'not-scheduled',
    ]);
  });

  test('is byte-deterministic', () => {
    const root = tempRoot();
    const config = configFor(root);
    const tasks = [
      taskFixture('com.beta', 'baseline', 'a'),
      taskFixture('com.alpha', 'version-transition', 'b'),
    ];
    const build = () =>
      buildBackfillReport({
        discovery: discoveryResult(tasks, [
          { targetId: 'bf-unattributed', reason: 'up-to-date' },
        ]),
        ledger: { schemaVersion: 1, targets: [], tasks: [] },
        usage: {
          totalTokens: 0,
          requests: 0,
          costUsd: null,
          costUnknownCount: 0,
        },
        config,
        maxTasks: 2,
        configPath: 'config.json',
      });
    expect(canonicalJson(build())).toBe(canonicalJson(build()));
  });

  test('fails closed and surfaces diagnostics for a broken inventory', async () => {
    const root = tempRoot();
    const result = await runBackfill(root, ['--mode', 'report'], {
      discovery: discoveryResult(
        [],
        [],
        [{ code: 'DISCOVERY_MANIFEST_MISSING', detail: 'manifest is missing' }],
      ),
    });
    expect(result.code).toBe(1);
    const document = parseEnvelope(result.out).result as BackfillReportDocument;
    expect(document.inventoryStatus).toBe('failed');
    expect(document.diagnostics).toEqual([
      { code: 'DISCOVERY_MANIFEST_MISSING', detail: 'manifest is missing' },
    ]);
    expect(document.apps).toEqual([]);
  });

  test('discovers with accepted keys and surfaces selector re-verification', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const accepted = taskFixture('com.alpha', 'baseline', 'a');
    const storage = storageFor(config);
    storage.upsertTask(accepted, 'completed-accepted');
    const reverify = taskFixture('com.alpha', 'independent-verification', 'b', {
      version: '2.0.0',
      predecessorTaskKey: accepted.taskKey.key,
    });
    let request: DiscoveryRequest | null = null;
    const result = await runBackfill(root, ['--mode', 'report'], {
      config,
      storage,
      discovery: discoveryResult([reverify]),
      onDiscover: (value) => {
        request = value;
      },
    });
    expect(result.code).toBe(0);
    expect(request).not.toBeNull();
    expect(request!.knownAcceptedKeys).toEqual([accepted.taskKey.key]);
    const document = parseEnvelope(result.out).result as BackfillReportDocument;
    expect(document.apps[0]!.counts).toMatchObject({
      discovered: 1,
      accepted: 1,
    });
    expect(document.apps[0]!.gaps[0]!.taskKey).toBe(reverify.taskKey.key);
    expect(document.apps[0]!.gaps[0]!.reasons).toContain(
      'selector-reverification',
    );
  });

  test('surfaces accepted tasks blocked by artifact evidence in plan and report', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const acceptedArtifact = taskFixture('com.alpha', 'baseline', 'a', {
      unresolvedReasons: ['DISCOVERY_ARTIFACT_EVIDENCE_INVALID'],
    });
    const seeded = storageFor(config);
    seeded.upsertTask(acceptedArtifact, 'completed-accepted');
    seeded.close();
    const discovered = discoveryResult([acceptedArtifact]);

    const plan = await runBackfill(root, ['--mode', 'plan'], {
      config,
      discovery: discovered,
    });
    expect(plan.code).toBe(0);
    const planDocument = parseEnvelope(plan.out)
      .result as BackfillBatchDocument;
    expect(planDocument.batches).toEqual([]);
    const planGap = planDocument.gaps.find(
      (gap) => gap.taskKey === acceptedArtifact.taskKey.key,
    );
    expect(planGap).toMatchObject({
      state: 'completed-accepted',
      reasons: ['DISCOVERY_ARTIFACT_EVIDENCE_INVALID'],
    });

    const report = await runBackfill(root, ['--mode', 'report'], {
      config,
      discovery: discovered,
    });
    expect(report.code).toBe(0);
    const reportDocument = parseEnvelope(report.out)
      .result as BackfillReportDocument;
    expect(reportDocument.apps[0]!.counts.accepted).toBe(1);
    const reportGap = reportDocument.apps[0]!.gaps.find(
      (gap) => gap.taskKey === acceptedArtifact.taskKey.key,
    );
    expect(reportGap).toMatchObject({
      state: 'completed-accepted',
      reasons: [
        'DISCOVERY_ARTIFACT_EVIDENCE_INVALID',
        'state:completed-accepted',
      ],
    });
  });
});

describe('backfill run', () => {
  test('dispatches the fake provider as a dry run and persists no acceptance', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const fresh = taskFixture('com.alpha', 'baseline', 'a');
    let controller: ControllerOptions | null = null;
    const provider = fakeProvider();
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '5'],
      {
        config,
        discovery: discoveryResult([fresh]),
        provider,
        controller: async (options) => {
          controller = options;
          return emptyReport({
            dryRun: true,
            dispatched: options.tasks.length,
            accepted: 0,
          });
        },
      },
    );
    expect(result.code).toBe(3);
    expect(controller!.dryRun).toBe(true);
    expect(controller!.tasks.map((task) => task.taskKey.key)).toEqual([
      fresh.taskKey.key,
    ]);
    const document = parseEnvelope(result.out).result as BackfillRunDocument;
    expect(document.execution).toEqual({
      provider: 'fake',
      status: 'dry-run',
      code: null,
      message: null,
    });
    expect(document.report!.dryRun).toBe(true);
    expect(document.progress).toMatchObject({
      selected: 1,
      accepted: 0,
      remaining: 1,
    });
    expect(provider.disposed).toBe(true);

    const reopened = createStorage(config.storagePath);
    try {
      expect(reopened.listTasks('completed-accepted')).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  test('caps selection and exits 3 when work remains', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const tasks = [
      taskFixture('com.alpha', 'baseline', 'a'),
      taskFixture('com.alpha', 'version-transition', 'b'),
      taskFixture('com.beta', 'baseline', 'c'),
    ];
    let dispatched: PlannedTask[] = [];
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '1'],
      {
        config,
        discovery: discoveryResult(tasks),
        controller: async (options) => {
          dispatched = options.tasks;
          return emptyReport({
            dryRun: true,
            dispatched: 1,
            accepted: 0,
          });
        },
      },
    );
    expect(result.code).toBe(3);
    expect(dispatched).toHaveLength(1);
    const document = parseEnvelope(result.out).result as BackfillRunDocument;
    expect(document.remainingBefore).toBe(2);
    expect(document.progress.remaining).toBe(3);
    expect(document.progress.selected).toBe(1);
  });

  test('skips a blocked prefix and dry-runs the first ready task', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const blocked = taskFixture('com.alpha', 'baseline', 'a', {
      version: '0.9.0',
      unresolvedReasons: ['DISCOVERY_EVIDENCE_NONE'],
    });
    const firstReady = taskFixture('com.alpha', 'baseline', 'b', {
      version: '1.0.0',
    });
    const secondReady = taskFixture('com.alpha', 'baseline', 'c', {
      version: '2.0.0',
    });
    let dispatched: PlannedTask[] = [];
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '1'],
      {
        config,
        discovery: discoveryResult([blocked, firstReady, secondReady]),
        controller: async (options) => {
          dispatched = options.tasks;
          return emptyReport({
            dryRun: true,
            dispatched: options.tasks.length,
            accepted: 0,
          });
        },
      },
    );
    expect(result.code).toBe(3);
    expect(dispatched.map((task) => task.taskKey.key)).toEqual([
      firstReady.taskKey.key,
    ]);
    const document = parseEnvelope(result.out).result as BackfillRunDocument;
    expect(document.gaps.map((gap) => gap.taskKey)).toContain(
      blocked.taskKey.key,
    );
    expect(
      document.gaps.find((gap) => gap.taskKey === blocked.taskKey.key)!.reasons,
    ).toContain('DISCOVERY_EVIDENCE_NONE');
  });

  test('retries a failed ledger task on the next run', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const failed = taskFixture('com.alpha', 'baseline', 'a');
    const storage = storageFor(config);
    storage.upsertTask(failed, 'failed');
    let dispatched: PlannedTask[] = [];
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '1'],
      {
        config,
        storage,
        discovery: discoveryResult([failed]),
        controller: async (options) => {
          dispatched = options.tasks;
          return emptyReport({
            dryRun: true,
            dispatched: options.tasks.length,
            accepted: 0,
          });
        },
      },
    );
    expect(result.code).toBe(3);
    expect(dispatched.map((task) => task.taskKey.key)).toEqual([
      failed.taskKey.key,
    ]);
    const document = parseEnvelope(result.out).result as BackfillRunDocument;
    expect(document.progress.selected).toBe(1);
  });

  test('reaches the next ready task after the first is accepted', async () => {
    const root = tempRoot();
    const config = configFor(root);
    const blocked = taskFixture('com.alpha', 'baseline', 'a', {
      version: '0.9.0',
      unresolvedReasons: ['DISCOVERY_EVIDENCE_NONE'],
    });
    const firstReady = taskFixture('com.alpha', 'baseline', 'b', {
      version: '1.0.0',
    });
    const secondReady = taskFixture('com.alpha', 'baseline', 'c', {
      version: '2.0.0',
    });
    const storage = storageFor(config);
    storage.upsertTask(firstReady, 'completed-accepted');
    let dispatched: PlannedTask[] = [];
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '1'],
      {
        config,
        storage,
        discovery: discoveryResult([blocked, firstReady, secondReady]),
        controller: async (options) => {
          dispatched = options.tasks;
          return emptyReport({
            dryRun: true,
            dispatched: options.tasks.length,
            accepted: 0,
          });
        },
      },
    );
    expect(result.code).toBe(3);
    expect(dispatched.map((task) => task.taskKey.key)).toEqual([
      secondReady.taskKey.key,
    ]);
  });

  test('checks the benchmark gate before any OMP dispatch', async () => {
    const root = tempRoot();
    const config = configFor(root);
    config.provider.kind = 'omp';
    const tasks = [taskFixture('com.alpha', 'baseline', 'a')];
    const provider = fakeProvider();
    let controllerCalls = 0;
    const result = await runBackfill(
      root,
      ['--mode', 'run', '--max-tasks', '1'],
      {
        config,
        discovery: discoveryResult(tasks),
        provider,
        controller: async () => {
          controllerCalls += 1;
          return emptyReport();
        },
      },
    );
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    const error = parseEnvelope(result.err);
    expect(error).toMatchObject({
      ok: false,
      error: {
        kind: 'failure',
        message: expect.stringContaining('BENCHMARK_GATE_REQUIRED'),
      },
    });
    expect(controllerCalls).toBe(0);
    expect(provider.disposed).toBe(false);
  });

  test('fails closed when inventory discovery failed', async () => {
    const root = tempRoot();
    const result = await runBackfill(root, ['--mode', 'run'], {
      discovery: discoveryResult(
        [],
        [],
        [{ code: 'DISCOVERY_MANIFEST_MISSING', detail: 'manifest is missing' }],
      ),
    });
    expect(result.code).toBe(1);
    const document = parseEnvelope(result.out).result as BackfillRunDocument;
    expect(document.inventoryStatus).toBe('failed');
    expect(document.execution).toEqual({
      provider: 'none',
      status: 'empty',
      code: 'DISCOVERY_FAILED',
      message: 'DISCOVERY_MANIFEST_MISSING',
    });
  });
});

describe('backfill inventory helpers', () => {
  test('detects fatal inventory diagnostics even when tasks exist', () => {
    expect(
      inventoryFailureCodes({
        tasks: [],
        skipped: [],
        diagnostics: [
          { code: 'DISCOVERY_MANIFEST_UNPARSEABLE', detail: 'bad json' },
        ],
      }),
    ).toEqual(['DISCOVERY_MANIFEST_UNPARSEABLE']);
    expect(
      inventoryFailureCodes({
        tasks: [taskFixture('com.alpha', 'baseline', 'a')],
        skipped: [],
        diagnostics: [
          { code: 'DISCOVERY_MANIFEST_UNPARSEABLE', detail: 'bad json' },
        ],
      }),
    ).toEqual(['DISCOVERY_MANIFEST_UNPARSEABLE']);
    expect(
      inventoryFailureCodes({
        tasks: [],
        skipped: [],
        diagnostics: [{ code: 'DISCOVERY_REGISTRY_MISSING', detail: 'x' }],
      }),
    ).toEqual(['DISCOVERY_REGISTRY_MISSING']);
  });
});

describe('backfill CLI validation', () => {
  test('rejects missing or invalid mode and invalid max-tasks', async () => {
    const root = tempRoot();
    const missing = await runBackfill(root, []);
    expect(missing.code).toBe(2);
    expect(parseEnvelope(missing.err)).toMatchObject({
      ok: false,
      error: { kind: 'usage' },
    });
    const invalid = await runBackfill(root, ['--mode', 'publish']);
    expect(invalid.code).toBe(2);
    const maxTasks = await runBackfill(root, [
      '--mode',
      'plan',
      '--max-tasks',
      '0',
    ]);
    expect(maxTasks.code).toBe(2);
  });
});
