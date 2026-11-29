// `backfill`: the historical-review backfill surface.
//
// One command with three modes:
//   plan   deterministic, capped batches over discovery output (no provider)
//   report per-app ledger/discovery counts, gaps, telemetry, resume command
//   run    dry-run the selected slice through the existing controller
//
// There is deliberately no provider loop here. Selection and its cap are
// computed before grouping so an early app's historical work cannot consume
// another app's current-work budget. Production OMP execution keeps the
// benchmark gate as its first check and then refuses fail-closed; the
// deterministic fake provider is always dispatched as a dry run, so a backfill
// probe can never persist synthetic accepted research into the disposable
// ledger.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BACKFILL_RUN_KIND,
  buildBackfillPlan,
  buildBackfillReport,
  inventoryFailureCodes,
  isArtifactBlockedTask,
} from '../backfill';
import type {
  BackfillBatch,
  BackfillBatchDocument,
  BackfillGap,
  BackfillReportDocument,
} from '../backfill';
import { assertAndroidPackageName, isPlainObject } from '../paths';
import { OMP_EXECUTION_BLOCKED } from '../provider/omp';
import { canonicalJson } from '../publisher';
import { EXIT_FAILURE, EXIT_INCOMPLETE, EXIT_OK } from '../types';
import type {
  DiscoveryResult,
  PlannedTask,
  ReviewConfig,
  ReviewProvider,
  ReviewStorage,
  RunReport,
  TaskState,
} from '../types';
import {
  acceptedTaskKeys,
  asUsage,
  buildDiscoveryRequest,
  parseOptions,
  UsageError,
} from './shared';
import type { CommandDeps, CommandOutcome, ParsedOptions } from './shared';
import { assertBenchmarkGate } from './run';

type BackfillMode = 'plan' | 'report' | 'run';

export interface BackfillRunDocument {
  schemaVersion: 1;
  kind: typeof BACKFILL_RUN_KIND;
  mode: 'run';
  /** Exact package filters; an empty array means every app. */
  apps: string[];
  maxTasks: number;
  /** Work discovery derived before any acceptance filtering. */
  totalTasks: number;
  /** Tasks not selected under `--max-tasks` before the run started. */
  remainingBefore: number;
  selectedBatches: BackfillBatch[];
  /** Every task intentionally not selected, with stable reasons. */
  gaps: BackfillGap[];
  progress: {
    discovered: number;
    selected: number;
    dispatched: number;
    accepted: number;
    rejected: number;
    failed: number;
    blocked: number;
    /** Work discovery still needs after this run (including unscheduled). */
    remaining: number;
  };
  report: RunReport | null;
  execution: {
    provider: 'fake' | 'omp' | 'none';
    status: 'completed' | 'dry-run' | 'blocked' | 'empty';
    code: string | null;
    message: string | null;
  };
  diagnostics: Array<{ code: string; detail: string }>;
  skipped: Array<{ targetId: string; reason: string }>;
  inventoryStatus: 'ok' | 'failed';
}

function parseMaxTasks(raw: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new UsageError('--max-tasks must be a positive integer');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new UsageError('--max-tasks must be a positive safe integer');
  }
  return value;
}

function writeArtifact(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, canonicalJson(value), 'utf8');
}

/** Write the mode document to `--json` and/or `<out>/<mode>.json`. */
function writeArtifacts(
  mode: BackfillMode,
  options: ParsedOptions,
  document: unknown,
): void {
  const jsonPath = options.values.get('--json');
  if (jsonPath !== undefined) writeArtifact(jsonPath, document);
  const outDir = options.values.get('--out');
  if (outDir !== undefined)
    writeArtifact(join(outDir, `${mode}.json`), document);
}

function filterApps(
  tasks: readonly PlannedTask[],
  apps: readonly string[],
): PlannedTask[] {
  if (apps.length === 0) return [...tasks];
  const allowed = new Set(apps);
  return tasks.filter((task) => allowed.has(task.identity.packageName));
}

function ledgerStates(
  storage: Pick<ReviewStorage, 'listTasks'>,
): Map<string, TaskState> {
  return new Map(
    storage.listTasks('all').map((task) => [task.taskKey, task.state]),
  );
}

/**
 * The manifest's explicit target classification is the only priority source.
 * A missing/unreadable manifest is reported by discovery; this map simply
 * stays empty and never guesses a "current" target.
 */
function readTargetClassifications(manifestPath: string): Map<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
      !isPlainObject(parsed) ||
      parsed.kind !== 'insights-backfill-manifest' ||
      parsed.manifestVersion !== 1 ||
      !Array.isArray(parsed.targets)
    ) {
      return new Map();
    }
    const classifications = new Map<string, string>();
    for (const row of parsed.targets) {
      if (!isPlainObject(row)) continue;
      if (
        typeof row.id === 'string' &&
        typeof row.classification === 'string'
      ) {
        classifications.set(row.id, row.classification);
      }
    }
    return classifications;
  } catch {
    return new Map();
  }
}

async function executePlan(
  options: ParsedOptions,
  deps: CommandDeps,
  config: ReviewConfig,
  apps: string[],
  maxTasks: number,
): Promise<CommandOutcome> {
  const storage = await deps.createStorage(config.storagePath);
  try {
    storage.migrate();
    const accepted = acceptedTaskKeys(storage);
    const discovered = await deps.discover(
      buildDiscoveryRequest(config, {
        knownAcceptedKeys: accepted,
        acceptedModels: storage.getAcceptedModels(),
        nowMs: deps.nowMs(),
      }),
    );
    const failures = inventoryFailureCodes(discovered);
    const document = buildBackfillPlan(filterApps(discovered.tasks, apps), {
      acceptedKeys: accepted,
      ledgerStates: ledgerStates(storage),
      targetClassifications: readTargetClassifications(config.manifestPath),
      apps,
      maxTasks,
      diagnostics: discovered.diagnostics,
      skippedTargets: discovered.skipped,
      inventoryFailed: failures.length > 0,
    });
    writeArtifacts('plan', options, document);
    return {
      result: document,
      exitCode: failures.length > 0 ? EXIT_FAILURE : EXIT_OK,
    };
  } finally {
    storage.close();
  }
}

async function executeReport(
  options: ParsedOptions,
  deps: CommandDeps,
  config: ReviewConfig,
  apps: string[],
  maxTasks: number,
  configPath: string,
): Promise<CommandOutcome> {
  const storage = await deps.createStorage(config.storagePath);
  try {
    storage.migrate();
    const accepted = acceptedTaskKeys(storage);
    // Accepted keys are passed so discovery emits selector-drift
    // re-verification tasks as fresh gaps instead of treating them as done.
    const discovered = await deps.discover(
      buildDiscoveryRequest(config, {
        knownAcceptedKeys: accepted,
        acceptedModels: storage.getAcceptedModels(),
        nowMs: deps.nowMs(),
      }),
    );
    const summary = storage.summary();
    const document: BackfillReportDocument = buildBackfillReport({
      discovery: discovered,
      ledger: storage.exportLedger(),
      usage: summary.usage,
      config,
      apps,
      maxTasks,
      configPath,
    });
    writeArtifacts('report', options, document);
    return {
      result: document,
      exitCode: document.inventoryStatus === 'failed' ? EXIT_FAILURE : EXIT_OK,
    };
  } finally {
    storage.close();
  }
}

function emptyRunDocument(
  tasks: number,
  selected: PlannedTask[],
  plan: BackfillBatchDocument,
  discovered: DiscoveryResult,
  apps: string[],
  maxTasks: number,
  execution: BackfillRunDocument['execution'],
): BackfillRunDocument {
  return {
    schemaVersion: 1,
    kind: BACKFILL_RUN_KIND,
    mode: 'run',
    apps,
    maxTasks,
    totalTasks: tasks,
    remainingBefore: tasks - selected.length,
    selectedBatches: plan.batches,
    gaps: plan.gaps,
    progress: {
      discovered: tasks,
      selected: selected.length,
      dispatched: 0,
      accepted: 0,
      rejected: 0,
      failed: 0,
      blocked: 0,
      remaining: tasks,
    },
    report: null,
    execution,
    diagnostics: discovered.diagnostics,
    skipped: discovered.skipped,
    inventoryStatus:
      inventoryFailureCodes(discovered).length > 0 ? 'failed' : 'ok',
  };
}

async function executeRun(
  options: ParsedOptions,
  deps: CommandDeps,
  config: ReviewConfig,
  apps: string[],
  maxTasks: number,
): Promise<CommandOutcome> {
  const storage = await deps.createStorage(config.storagePath);
  let provider: ReviewProvider | null = null;
  try {
    storage.migrate();
    const accepted = acceptedTaskKeys(storage);
    const request = buildDiscoveryRequest(config, {
      knownAcceptedKeys: accepted,
      acceptedModels: storage.getAcceptedModels(),
      nowMs: deps.nowMs(),
    });
    // Real OMP execution is fail-closed, but the benchmark gate is checked
    // first: a production bulk path must never bypass the approved gate on its
    // way to the refusal. The fake provider is a dry-run probe and is exempt.
    if (config.provider.kind === 'omp') {
      await assertBenchmarkGate(config, request);
    }
    const discovered = await deps.discover(request);
    const inventoryFailures = inventoryFailureCodes(discovered);
    const acceptedSet = new Set(accepted);
    const tasks = filterApps(discovered.tasks, apps).filter(
      (task) =>
        !acceptedSet.has(task.taskKey.key) || isArtifactBlockedTask(task),
    );
    const targetClassifications = readTargetClassifications(
      config.manifestPath,
    );
    const plan = buildBackfillPlan(tasks, {
      acceptedKeys: accepted,
      ledgerStates: ledgerStates(storage),
      targetClassifications,
      apps,
      maxTasks,
      diagnostics: discovered.diagnostics,
      skippedTargets: discovered.skipped,
      inventoryFailed: inventoryFailures.length > 0,
    });
    const byKey = new Map(tasks.map((task) => [task.taskKey.key, task]));
    const selectedTasks = plan.batches
      .flatMap((batch) => batch.taskKeys)
      .map((key) => byKey.get(key))
      .filter((task): task is PlannedTask => task !== undefined);

    if (inventoryFailures.length > 0) {
      const document = emptyRunDocument(
        tasks.length,
        selectedTasks,
        plan,
        discovered,
        apps,
        maxTasks,
        {
          provider: 'none',
          status: 'empty',
          code: 'DISCOVERY_FAILED',
          message: inventoryFailures.join('; '),
        },
      );
      writeArtifacts('run', options, document);
      return { result: document, exitCode: EXIT_FAILURE };
    }

    // Real execution was gated before discovery; the refusal below is the
    // fail-closed production outcome once the gate is satisfied.
    if (selectedTasks.length === 0) {
      const document = emptyRunDocument(
        tasks.length,
        selectedTasks,
        plan,
        discovered,
        apps,
        maxTasks,
        {
          provider: 'none',
          status: 'empty',
          code: null,
          message: null,
        },
      );
      writeArtifacts('run', options, document);
      return {
        result: document,
        exitCode: tasks.length > 0 ? EXIT_INCOMPLETE : EXIT_OK,
      };
    }

    // Production execution is fail-closed today. Record the exact refusal and
    // leave the selected work untouched; never start a provider or invent
    // evidence to simulate a completed backfill.
    if (config.provider.kind === 'omp') {
      const document = emptyRunDocument(
        tasks.length,
        selectedTasks,
        plan,
        discovered,
        apps,
        maxTasks,
        {
          provider: 'omp',
          status: 'blocked',
          code: 'OMP_EXECUTION_BLOCKED',
          message: OMP_EXECUTION_BLOCKED,
        },
      );
      writeArtifacts('run', options, document);
      return { result: document, exitCode: EXIT_INCOMPLETE };
    }

    // The fake provider is a scheduling probe, not research. Dry-run dispatch
    // never calls the provider, never begins a run, and never writes accepted
    // task state; a synthetic acceptance would make discovery skip real work.
    provider = await deps.createFakeProvider();
    const report = await deps.runController({
      config,
      storage,
      tasks: selectedTasks,
      provider,
      buildPacket: deps.buildPacket,
      validateOutput: deps.validateOutput,
      dryRun: true,
    });
    const remaining = Math.max(0, tasks.length - report.accepted);
    const document: BackfillRunDocument = {
      schemaVersion: 1,
      kind: BACKFILL_RUN_KIND,
      mode: 'run',
      apps,
      maxTasks,
      totalTasks: tasks.length,
      remainingBefore: tasks.length - selectedTasks.length,
      selectedBatches: plan.batches,
      gaps: plan.gaps,
      progress: {
        discovered: tasks.length,
        selected: selectedTasks.length,
        dispatched: report.dispatched,
        accepted: report.accepted,
        rejected: report.rejected,
        failed: report.failed,
        blocked: report.blocked,
        remaining,
      },
      report,
      execution: {
        provider: 'fake',
        status: 'dry-run',
        code: null,
        message: null,
      },
      diagnostics: discovered.diagnostics,
      skipped: discovered.skipped,
      inventoryStatus: 'ok',
    };
    writeArtifacts('run', options, document);
    return {
      result: document,
      exitCode:
        remaining > 0 || report.blocked > 0 || report.failed > 0
          ? EXIT_INCOMPLETE
          : EXIT_OK,
    };
  } finally {
    try {
      if (provider) await provider.dispose();
    } finally {
      storage.close();
    }
  }
}

export async function backfillCommand(
  args: string[],
  deps: CommandDeps,
): Promise<CommandOutcome> {
  const options = parseOptions(args, {
    values: ['--mode', '--max-tasks', '--out', '--json'],
    lists: ['--app'],
  });
  const mode = options.values.get('--mode');
  if (mode !== 'plan' && mode !== 'report' && mode !== 'run') {
    throw new UsageError('--mode must be one of plan, report, run');
  }
  const apps = [...new Set(options.lists.get('--app') ?? [])].sort();
  for (const app of apps) asUsage(() => assertAndroidPackageName(app, '--app'));
  const configPath =
    options.values.get('--config') ?? 'insights-review.config.json';
  const config = deps.loadConfig(configPath);
  const maxTasksRaw = options.values.get('--max-tasks');
  const maxTasks =
    maxTasksRaw === undefined
      ? config.limits.maxTasksPerRun
      : parseMaxTasks(maxTasksRaw);

  switch (mode) {
    case 'plan':
      return executePlan(options, deps, config, apps, maxTasks);
    case 'report':
      return executeReport(options, deps, config, apps, maxTasks, configPath);
    case 'run':
      return executeRun(options, deps, config, apps, maxTasks);
  }
}
