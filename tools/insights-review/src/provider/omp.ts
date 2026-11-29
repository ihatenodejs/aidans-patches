// Bounded OMP provider adapter (plan 08).
//
// Parent side: every job runs in a separate Bun worker process so a crash,
// runaway loop, or provider SDK failure cannot take down the controller. The
// worker receives one JSON job file, is restricted to the five narrow evidence
// tools, and writes one JSON result file. Wall-clock limits are enforced here
// by killing the process; the worker also receives an absolute SDK deadline.
//
// Process separation is not a security sandbox. `cwd`, a five-name SDK tool
// list, and `restrictToolNames` reduce what the SDK offers the model, but the
// child still has the operator's filesystem and network access and reads
// operator auth state to call a provider. Real execution therefore fails
// closed until an OS-level least-privilege boundary (plan 17) is implemented
// and verified. The exported production provider has no caller-controlled
// worker path and no test seam: production dispatch consults
// {@link ompExecutionBlocker} before touching the filesystem, and the worker
// re-checks the same gate before importing a session. Parent-side process
// interpretation is a pure function ({@link interpretWorkerTermination}) so
// the timeout/lost-result paths can be unit-tested without spawning anything.
//
// The attended-only exception is {@link createOmpBenchmarkProvider}: it may
// spawn the SAME worker script, but only wrapped in `/usr/bin/sandbox-exec`
// with a {@link buildWorkerSandboxProfile} profile, and only after the
// synthetic sandbox probe has passed on this host. It never weakens the
// worker's own execution gate — the worker still refuses provider sessions
// until plan 17 completes — so a benchmark spawn today exercises the sandbox
// boundary and fails honestly rather than reaching a provider.
//
// The SDK is imported dynamically only when an option object or worker
// session is actually constructed, so importing this module (for tests or
// fake-provider runs) never loads the coding agent.

import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { runSandboxProbe, type SandboxProbeReport } from '../sandbox-probe';
// Profile construction is authored-time known; a missing profile module must
// fail the build, not a running benchmark job.
import { buildWorkerSandboxProfile } from './sandbox-profile';
import type {
  CreateAgentSessionOptions,
  CustomTool,
} from '@oh-my-pi/pi-coding-agent';
import type {
  ModelSelector,
  ProviderJobRequest,
  ProviderJobResult,
  ProviderJobStatus,
  ResolvedModel,
  ReviewConfig,
  ReviewProvider,
  UsageRecord,
} from '../types';

/**
 * Why real OMP execution is refused. Kept as one exported string so operators
 * and tests see the exact missing boundary rather than a generic failure.
 */
export const OMP_EXECUTION_BLOCKED =
  'real OMP execution is disabled: no verified OS-level least-privilege boundary exists and the SDK has no ' +
  'pre-request output-token ceiling. The worker cwd, stripped environment, and SDK tool allowlist are capability ' +
  'reductions, not a sandbox; the child process still has the operator filesystem and network access and the SDK ' +
  'reads operator auth state. Implement and verify a process sandbox (plan 17) and an enforceable per-request ' +
  'output cap before enabling provider runs.';

/**
 * Returned by every production dispatch until the execution boundary exists.
 * Deliberately unconditional: no environment variable, config field, or
 * caller-supplied option may turn real provider execution on early. The worker
 * calls this too, so pointing any harness at `omp-worker.ts` still cannot make
 * a provider request.
 */
export function ompExecutionBlocker(): string | null {
  return OMP_EXECUTION_BLOCKED;
}

/** Shared per-session provider-request budget for the SDK dispatch seam. */
export interface RequestBudget {
  used: number;
}

const OMP_REQUEST_LIMIT_EXCEEDED = 'provider request limit exceeded';
const MAX_DIAGNOSTIC_CHARS = 300;

/**
 * Removes credential-shaped text from anything the adapter exposes in a result
 * or error field, and bounds its length. Provider/SDK exceptions can embed
 * headers, auth fragments, or request bodies; the controller persists error
 * strings, so no raw exception text may pass through unredacted. Exported for
 * the worker and the process-boundary tests.
 */
export function redactDiagnostic(
  value: unknown,
  maxChars = MAX_DIAGNOSTIC_CHARS,
): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const text = value
    .replace(
      /\b(?:sk|rk|pk|ghp|gho|ghs|ghu|xox[abp])[-_][A-Za-z0-9_-]{8,}/gi,
      '[redacted]',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(
      /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
      '$1[redacted]',
    )
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//[redacted]@');
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}[truncated]`
    : text;
}

/**
 * The only tool names a worker may use. This is an SDK tool-list restriction,
 * not an OS sandbox: it constrains what the model can invoke, not what the
 * process can reach. Nothing else (shell, write, task/subagents, browser, MCP)
 * is admitted, and `restrictToolNames` keeps the restricted SDK branch.
 */
export const OMP_EVIDENCE_TOOL_NAMES = [
  'read_evidence',
  'search_evidence',
  'lookup_implementation',
  'request_evidence',
  'submit_findings',
] as const;

/** The subset of Bun's subprocess handle this adapter uses (survives tracing). */
interface SpawnedWorker {
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

function costUnknownUsage(requests: number, outputTokens = 0): UsageRecord {
  return {
    requests,
    inputTokens: 0,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: outputTokens,
    toolCalls: 0,
    costUsd: null,
    costUnknown: true,
  };
}

const USAGE_LOWER_BOUND_NOTE =
  'usage counters are a lower bound, not a measured total';

/**
 * A worker that ran but did not produce trustworthy usage is charged one
 * request as a conservative lower bound: it may have reached the provider
 * before failing, and undercounting would understate the budget. The counter
 * is not a measured total, so callers that know the process outcome was lost
 * append {@link USAGE_LOWER_BOUND_NOTE} to the diagnostic instead of implying
 * an exact count.
 */
function failedResult(
  error: string,
  requests = 0,
  usageLowerBound = false,
): ProviderJobResult {
  return {
    status: 'failed',
    terminal: false,
    rawOutput: null,
    usage: costUnknownUsage(requests),
    resolvedModel: null,
    error: usageLowerBound ? `${error}; ${USAGE_LOWER_BOUND_NOTE}` : error,
  };
}

/**
 * Builds the exact createAgentSession option object used by the worker.
 *
 * Async only because the pinned SDK must be imported lazily (a static import
 * would load the coding agent whenever this module is imported), and the
 * in-memory session manager is an SDK object. Otherwise it performs no I/O,
 * mutates no shared state, and is deterministic for a given request, config,
 * selector, tool list, and clock reading. Exported so tests can assert the
 * pinned option names and restricted values directly.
 *
 * `spawns: ''` is the pinned SDK's "disabled" spawn policy (an empty allowed
 * agent list); it is a valid value and therefore does not throw. There is no
 * `task` tool in `toolNames`, so subagent recursion is impossible even if the
 * policy were misread.
 *
 * These options restrict the SDK session, not the OS process. `cwd` is a
 * default working directory, not a jail; `restrictToolNames` limits the model's
 * tool surface but does not remove ambient filesystem, environment, or network
 * capability from the worker process.
 *
 * When `budget` is supplied, the returned options also install the SDK's
 * pre-dispatch hook: every main-loop request (retries included) consumes one
 * unit and the request is refused once the attempt limit is reached. This is a
 * real cap, unlike the post-hoc output-token check.
 */
export async function buildSessionOptions(
  request: ProviderJobRequest,
  config: ReviewConfig,
  selector: ModelSelector,
  customTools: CustomTool[] = [],
  budget?: RequestBudget,
): Promise<CreateAgentSessionOptions> {
  // A static import is forbidden here: importing this module (for tests or
  // fake-provider runs) must not load the pinned SDK. The module is a literal
  // pinned dependency, so the dynamic import is the deliberate boundary.
  const { SessionManager } = await import('@oh-my-pi/pi-coding-agent');
  // A non-finite or negative limit admits no request rather than an unbounded
  // number. The caller validates the same value before creating a session.
  const maxRequests = Number.isFinite(request.limits.maxRequests)
    ? Math.max(0, Math.floor(request.limits.maxRequests))
    : 0;
  return {
    // The worker process starts in its own job directory (both the production
    // spawn and the attended sandboxed spawn use it as the process cwd). Pin
    // the session to that directory: provider.workDir is the *parent* of the
    // job dirs, and SDK project-settings discovery would look for
    // `<workDir>/.omp/config.yml`, which the sandbox profile does not permit.
    cwd: process.cwd(),
    // No process-wide settings/effects binding from this session.
    bindProcessState: false,
    spawns: '',
    sessionManager: SessionManager.inMemory(process.cwd()),
    // Explicit model selection only; retries never silently walk a fallback
    // chain. The worker attempts the configured fallback itself and reports it.
    modelPattern: selector.selector,
    disableModelFallback: true,
    disableServerSideFallback: true,
    // Direct system prompt from the controller; no magic keywords.
    systemPrompt: request.instructions,
    deadline: Date.now() + request.limits.wallTimeMs,
    // Discovery and capability restrictions.
    disableExtensionDiscovery: true,
    enableMCP: false,
    enableLsp: false,
    excludeAgentsMd: true,
    noContextFiles: true,
    skills: [],
    rules: [],
    toolNames: [...OMP_EVIDENCE_TOOL_NAMES],
    restrictToolNames: true,
    // Without this the restricted branch of createAgentSession drops
    // `customTools` entirely (the SDK filters explicit custom tools when
    // restrictToolNames is set), so the five evidence tools would never reach
    // the session. It only admits caller-supplied SDK tools; discovered
    // extensions, MCP, and ambient tools remain disabled.
    allowRestrictedCustomTools: true,
    // Supplied by the worker; the names are pinned by OMP_EVIDENCE_TOOL_NAMES.
    customTools,
    // The pinned SDK calls this before every main-loop request, retries
    // included. Refusing here is the only enforceable request cap; it counts
    // across fallback sessions because the worker shares one budget object.
    ...(budget === undefined
      ? {}
      : {
          assertDispatchModel: () => {
            if (budget.used + 1 > maxRequests) {
              throw new Error(OMP_REQUEST_LIMIT_EXCEEDED);
            }
            budget.used += 1;
          },
        }),
  };
}

/**
 * Minimal environment: only what is needed to run Bun and resolve credentials.
 * This reduces accidental secret propagation but is not an OS sandbox: HOME
 * exposes operator auth and caches, and inheriting nothing does not restrict
 * filesystem or network access.
 */
function workerEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function asFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Counters from an external process must not be fractional or negative. */
function asCount(value: unknown): number {
  return Math.floor(Math.max(0, asFiniteNumber(value)));
}

function normalizeUsage(value: Record<string, unknown> | null): UsageRecord {
  if (value === null) return costUnknownUsage(0);
  const costUsd =
    typeof value.costUsd === 'number' && Number.isFinite(value.costUsd)
      ? value.costUsd
      : null;
  return {
    requests: asCount(value.requests),
    inputTokens: asFiniteNumber(value.inputTokens),
    outputTokens: asFiniteNumber(value.outputTokens),
    cacheReadTokens: asFiniteNumber(value.cacheReadTokens),
    cacheWriteTokens: asFiniteNumber(value.cacheWriteTokens),
    reasoningTokens: asFiniteNumber(value.reasoningTokens),
    totalTokens: asFiniteNumber(value.totalTokens),
    toolCalls: asCount(value.toolCalls),
    costUsd,
    // Unknown pricing is never upgraded to a fabricated zero.
    costUnknown: costUsd === null ? true : value.costUnknown === true,
  };
}

function normalizeModel(
  value: Record<string, unknown> | null,
): ResolvedModel | null {
  if (value === null) return null;
  if (
    value.role !== 'extractor' &&
    value.role !== 'analyst' &&
    value.role !== 'reviewer'
  ) {
    return null;
  }
  return {
    role: value.role,
    selector: typeof value.selector === 'string' ? value.selector : '',
    modelId: typeof value.modelId === 'string' ? value.modelId : null,
    usedFallback: value.usedFallback === true,
  };
}

/** Worker result payloads are external process output: validate used fields. */
function asResultRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const JOB_STATUSES: Record<string, ProviderJobStatus> = {
  completed: 'completed',
  failed: 'failed',
  timeout: 'timeout',
  cancelled: 'cancelled',
};

/**
 * Upper bound on the result envelope the parent accepts. The worker bounds its
 * own submitted output well below this; the larger envelope leaves room for
 * usage/model metadata while still refusing an unbounded read.
 */
const MAX_WORKER_RESULT_BYTES = 256 * 1024;

/**
 * The only worker this module may ever start. Not exported and never
 * caller-controlled; real execution is gated behind
 * {@link ompExecutionBlocker} until an OS sandbox exists.
 */
const REAL_WORKER_PATH = join(import.meta.dir, 'omp-worker.ts');

/** Pinned macOS sandbox loader. Deliberately not configurable in production. */
const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec';

/** ISO 8601 with a UTC offset; `Date.parse` alone admits too many shapes. */
const ISO_8601_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Operator authorization carried by the benchmark provider. This is an
 * attestation for the command log and the worker's sandbox log line, not an
 * authentication secret: attendance itself is the control, and the factory
 * still refuses to start unless the sandbox boundary verifies.
 */
export interface OmpBenchmarkAuthorization {
  readonly kind: 'operator-attended-benchmark';
  readonly authorizedAtIso: string;
}

/**
 * Job-field the benchmark provider writes so the spawned worker can log HOW it
 * was started. Logging only: the worker never branches on this field, and
 * {@link ompExecutionBlocker} stays unconditional inside the worker.
 */
export interface WorkerSandboxIndication {
  readonly kind: 'sandbox-exec';
  readonly authorizedAtIso: string;
}

/**
 * The subset of Bun's subprocess handle the benchmark adapter uses. Exported
 * structurally so the attended-only `spawnImpl` seam can stand in for
 * `Bun.spawn` in tests without any process being created.
 */
export interface OmpBenchmarkWorkerHandle {
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

/** Exact spawn plan the provider hands to the (injectable) spawn. */
export interface OmpBenchmarkSpawnPlan {
  readonly cmd: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

export type OmpBenchmarkSpawn = (
  plan: OmpBenchmarkSpawnPlan,
) => OmpBenchmarkWorkerHandle;

/**
 * Structural mirror of the profile builder from `./sandbox-profile`. Declared
 * structurally so the benchmark seam can substitute a fixed profile in tests.
 */
export type OmpBenchmarkProfileBuilder = (options: {
  readonly jobDir: string;
  readonly workspaceRoot: string;
  readonly ompHomeDir: string;
  readonly bunPath: string;
}) => { readonly profile: string; readonly limitations: readonly string[] };

/**
 * Attended-only dependency seams. The benchmark command passes nothing; tests
 * inject handles so no process, probe, or profile ever runs. None of these
 * seams can enable provider execution: the worker's own gate stays
 * unconditional regardless of how the worker was started.
 */
export interface OmpBenchmarkDeps {
  /** Stands in for `Bun.spawn`; captures the sandboxed spawn plan. */
  readonly spawnImpl?: OmpBenchmarkSpawn;
  /** Stands in for the real synthetic probe; defaults to `runSandboxProbe`. */
  readonly probeImpl?: () => SandboxProbeReport;
  /** Stands in for the real profile builder; defaults to dynamic import. */
  readonly profileImpl?: OmpBenchmarkProfileBuilder;
  /** Pinned default; tests point it at a missing path to simulate absence. */
  readonly sandboxExecPath?: string;
}

/**
 * Fails closed unless the host can provide the sandbox loader: macOS plus an
 * executable file at the pinned path. Returned as a refusal string so both the
 * factory (throw) and dispatch (failed result) can use one check.
 */
function sandboxExecRefusal(path: string): string | null {
  if (process.platform !== 'darwin') {
    return `benchmark provider refuses to start: sandbox-exec requires macOS (platform is ${process.platform})`;
  }
  try {
    accessSync(path, fsConstants.X_OK);
    if (!statSync(path).isFile()) throw new Error('not a regular file');
    return null;
  } catch {
    return `benchmark provider refuses to start: sandbox-exec is not available or not executable at ${path}`;
  }
}

/**
 * The probe is the only verified evidence that this host's sandbox-exec
 * actually denies reads/writes/network and permits the designated output.
 * Anything short of `restricted` means "no sandbox claim", so the provider
 * refuses to exist rather than spawning unsandboxed workers.
 */
function probeRefusal(report: SandboxProbeReport): string {
  return `benchmark provider refuses to start: the synthetic sandbox probe did not pass on this host (status: ${report.status}); see sandbox-probe failures for the explicit reasons`;
}

function assertBenchmarkAuthorization(auth: OmpBenchmarkAuthorization): void {
  if (
    auth === null ||
    typeof auth !== 'object' ||
    auth.kind !== 'operator-attended-benchmark'
  ) {
    throw new Error(
      'benchmark provider requires explicit operator attendance: auth { kind: "operator-attended-benchmark", authorizedAtIso }',
    );
  }
  const { authorizedAtIso } = auth;
  if (
    typeof authorizedAtIso !== 'string' ||
    !ISO_8601_TIMESTAMP.test(authorizedAtIso) ||
    Number.isNaN(Date.parse(authorizedAtIso))
  ) {
    throw new Error(
      'benchmark authorization authorizedAtIso must be a valid ISO 8601 timestamp',
    );
  }
}

/** Default spawn: same shape as the production worker spawn, never piped. */
function defaultBenchmarkSpawn(
  plan: OmpBenchmarkSpawnPlan,
): OmpBenchmarkWorkerHandle {
  return Bun.spawn({
    cmd: [...plan.cmd],
    cwd: plan.cwd,
    env: plan.env,
    stdout: 'ignore',
    stderr: 'ignore',
  });
}

/**
 * How a spawned worker ended, as observed by the parent. Exported only as the
 * inert input to {@link interpretWorkerTermination}: constructing one does not
 * start anything.
 */
export type WorkerTermination =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'exit'; readonly exitCode: number | null }
  | { readonly kind: 'missing-result' }
  | { readonly kind: 'oversized-result'; readonly bytes: number }
  | { readonly kind: 'payload'; readonly payload: unknown };

/** Context {@link interpretWorkerTermination} needs to shape a result. */
export interface WorkerResultContext {
  readonly role: ProviderJobRequest['role'];
  readonly selector: string;
  readonly wallTimeMs: number;
  readonly maxRequests: number;
}

/**
 * Pure parent-side result interpretation: no filesystem, process, or clock
 * access. Kept separate from the (currently unreachable) spawn path so
 * timeout, lost-result, and envelope-validation behavior is unit-testable
 * without executing a worker. A process whose outcome was lost may still have
 * reached the provider, so those branches report one request as a lower bound
 * and say so in the diagnostic rather than implying an exact count.
 */
export function interpretWorkerTermination(
  termination: WorkerTermination,
  context: WorkerResultContext,
): ProviderJobResult {
  switch (termination.kind) {
    case 'timeout':
      return {
        status: 'cancelled',
        terminal: false,
        rawOutput: null,
        usage: costUnknownUsage(1),
        resolvedModel: {
          role: context.role,
          selector: context.selector,
          modelId: null,
          usedFallback: false,
        },
        error: `wall time limit ${context.wallTimeMs}ms exceeded; ${USAGE_LOWER_BOUND_NOTE}`,
      };
    case 'exit':
      return failedResult(
        `worker exited with code ${String(termination.exitCode)}`,
        1,
        true,
      );
    case 'missing-result':
      return failedResult('worker produced no readable result', 1, true);
    case 'oversized-result':
      return failedResult(
        `worker result file exceeded ${MAX_WORKER_RESULT_BYTES} bytes (${termination.bytes} bytes)`,
        1,
        true,
      );
    case 'payload':
      return interpretWorkerPayload(termination.payload, context);
  }
}

function interpretWorkerPayload(
  parsed: unknown,
  context: WorkerResultContext,
): ProviderJobResult {
  const result = asResultRecord(parsed);
  if (!result) {
    return failedResult('worker result is not a JSON object', 1, true);
  }

  const rawStatus = typeof result.status === 'string' ? result.status : '';
  const status = JOB_STATUSES[rawStatus];
  if (!status) {
    return failedResult('worker result has an invalid status', 1, true);
  }

  const usage = normalizeUsage(asResultRecord(result.usage));
  // The worker reconciles dispatches, assistant turns, and retries and
  // reports the result. Never collapse that to one here: a multi-turn or
  // retried run would be undercounted. A completed run necessarily made at
  // least one request, so only the impossible zero case is floored.
  if (status === 'completed' && usage.requests < 1) usage.requests = 1;
  const resolvedModel = normalizeModel(asResultRecord(result.resolvedModel));
  if (usage.requests > context.maxRequests) {
    return {
      status: 'failed',
      terminal: false,
      rawOutput: null,
      usage,
      resolvedModel,
      error: `provider request limit exceeded: worker reported ${usage.requests} requests, limit ${context.maxRequests}`,
    };
  }
  return {
    status,
    terminal: result.terminal === true,
    rawOutput: typeof result.rawOutput === 'string' ? result.rawOutput : null,
    usage,
    resolvedModel,
    error: redactDiagnostic(result.error, 1000),
  };
}

/**
 * The public production provider: no caller-controlled worker path and no
 * injectable process. Every current call fails closed at
 * {@link ompExecutionBlocker}; the spawn below is future-disabled code.
 */
export async function createOmpProvider(
  config: ReviewConfig,
): Promise<ReviewProvider> {
  const workDir = resolve(config.provider.workDir);
  const active = new Set<SpawnedWorker>();
  let disposed = false;

  return {
    kind: 'omp',
    async run(request: ProviderJobRequest): Promise<ProviderJobResult> {
      if (disposed) return failedResult('provider is disposed');
      // Fails closed before validating the request or touching the filesystem.
      // Unconditional today: no environment variable, config field, or extra
      // argument can enable real execution. If execution is blocked, no
      // process starts, so the zero counters below are exact absence of use
      // (costUnknown marks them as unpriced rather than a completed run).
      const blocker = ompExecutionBlocker();
      if (blocker !== null) {
        return failedResult(blocker);
      }
      if (
        !Number.isFinite(request.limits.wallTimeMs) ||
        request.limits.wallTimeMs <= 0
      ) {
        return failedResult(
          'wall time limit must be a positive number of milliseconds',
        );
      }
      const selector = config.provider.roles[request.role];
      if (!selector)
        return failedResult(
          `no model selector configured for role ${request.role}`,
        );
      const maxRequests = Number.isFinite(request.limits.maxRequests)
        ? Math.max(0, Math.floor(request.limits.maxRequests))
        : 0;

      mkdirSync(workDir, { recursive: true });
      const jobDir = mkdtempSync(join(workDir, 'job-'));
      const jobPath = join(jobDir, 'job.json');
      const resultPath = join(jobDir, 'result.json');

      let proc: SpawnedWorker | undefined;
      try {
        writeFileSync(
          jobPath,
          JSON.stringify({ request, config, selector }),
          'utf8',
        );
        // Worker output is never captured: provider SDKs and transports can
        // print credentials, auth state, or request bodies, and the controller
        // persists error strings. 'ignore' also removes any pipe the child
        // could block on when it writes unbounded diagnostics.
        // This spawn is unreachable while ompExecutionBlocker() is
        // unconditional. It is kept as future-disabled code for plan 17 and
        // must not be enabled before the sandbox and output ceiling exist.
        proc = Bun.spawn({
          cmd: [process.execPath, REAL_WORKER_PATH, jobPath, resultPath],
          cwd: workDir,
          env: workerEnvironment(),
          stdout: 'ignore',
          stderr: 'ignore',
        });
        active.add(proc);
        return await awaitWorkerOutcome(proc, resultPath, {
          role: request.role,
          selector: selector.selector,
          wallTimeMs: request.limits.wallTimeMs,
          maxRequests,
        });
      } catch {
        // Spawn/read failures can embed paths and environment details; keep
        // the diagnostic fixed and non-secret-bearing. If a process had
        // started, any provider use is unknown, so one request is a lower
        // bound and the diagnostic says so.
        return failedResult(
          'worker process failed',
          proc ? 1 : 0,
          proc !== undefined,
        );
      } finally {
        if (proc) {
          if (proc.exitCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // Already exited.
            }
          }
          active.delete(proc);
        }
        rmSync(jobDir, { recursive: true, force: true });
      }
    },
    async dispose(): Promise<void> {
      disposed = true;
      for (const proc of active) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
      active.clear();
    },
  };
}

/**
 * Shared post-spawn pipeline: wall-clock timeout with SIGKILL, nonzero-exit
 * mapping, bounded result read, and payload interpretation. Pure with respect
 * to the injected handle — every filesystem read is bounded, and every
 * termination path flows through {@link interpretWorkerTermination} so
 * usage normalization and the lower-bound honesty notes are identical for the
 * production and benchmark providers. `context.wallTimeMs` drives the timer.
 */
async function awaitWorkerOutcome(
  proc: SpawnedWorker,
  resultPath: string,
  context: WorkerResultContext,
): Promise<ProviderJobResult> {
  const timedOut = Symbol('timeout');
  const timeout = Promise.withResolvers<typeof timedOut>();
  const timer = setTimeout(() => timeout.resolve(timedOut), context.wallTimeMs);
  try {
    const outcome = await Promise.race([proc.exited, timeout.promise]);
    clearTimeout(timer);

    if (outcome === timedOut) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // The process may already have exited between race and kill.
      }
      await proc.exited;
      return interpretWorkerTermination({ kind: 'timeout' }, context);
    }

    if (proc.exitCode !== 0) {
      return interpretWorkerTermination(
        { kind: 'exit', exitCode: proc.exitCode },
        context,
      );
    }

    let resultBytes: number;
    try {
      resultBytes = statSync(resultPath).size;
    } catch {
      return interpretWorkerTermination({ kind: 'missing-result' }, context);
    }
    if (resultBytes > MAX_WORKER_RESULT_BYTES) {
      return interpretWorkerTermination(
        { kind: 'oversized-result', bytes: resultBytes },
        context,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resultPath, 'utf8'));
    } catch {
      // Parse errors can quote the input, which may be provider output.
      return interpretWorkerTermination({ kind: 'missing-result' }, context);
    }
    return interpretWorkerTermination(
      { kind: 'payload', payload: parsed },
      context,
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Attended-only benchmark provider (plan 08/17 bridge).
 *
 * This is the ONLY code path allowed to spawn {@link REAL_WORKER_PATH} today.
 * It exists so the benchmark command can exercise the real worker boundary,
 * under constraints the production provider never had:
 *
 * - Construction refuses (throws, operator-visible before any work) unless
 *   operator attendance is attested ({@link OmpBenchmarkAuthorization}),
 *   `sandbox-exec` is present and executable at the pinned path on macOS, and
 *   the synthetic probe (`runSandboxProbe`) reports `restricted` on this host.
 * - Every job runs the worker as
 *   `sandbox-exec -f <profile> bun omp-worker.ts <job> <result>` where the
 *   profile is built per job by `buildWorkerSandboxProfile` from
 *   `./sandbox-profile`: default-deny, write only under the job directory,
 *   read-only access to the workspace SDK sources and the operator's OMP auth
 *   directory (`~/.omp`), Bun pinned as the only executable. `TMPDIR` is
 *   pointed inside the job directory so SDK temporary writes stay inside the
 *   only writable path the profile admits.
 * - Results map through the exact same parent-side pipeline as the production
 *   provider ({@link awaitWorkerOutcome} → {@link interpretWorkerTermination}):
 *   timeout kill, bounded result read, usage normalization, and the
 *   costUnknown/lower-bound honesty rules. A nonzero worker exit — including
 *   `sandbox-exec` rejecting the profile — maps to a failed result, never a
 *   retry.
 *
 * What this does NOT do: weaken the worker's execution gate. The worker still
 * consults {@link ompExecutionBlocker} and refuses provider sessions, so a
 * benchmark spawn today yields failed results carrying
 * {@link OMP_EXECUTION_BLOCKED} — the sandbox boundary and harness are
 * exercised honestly while plan 17's remaining boundary (pre-request output
 * ceiling) is still missing. The sandbox indication written into the job file
 * is logging only inside the worker.
 *
 * The `deps` seams exist for unit tests and attended diagnostics only: they
 * substitute process handles, probe reports, profile builders, and the
 * sandbox-exec path. They cannot enable provider execution, and the benchmark
 * command passes none of them.
 */
export async function createOmpBenchmarkProvider(
  config: ReviewConfig,
  auth: OmpBenchmarkAuthorization,
  deps: OmpBenchmarkDeps = {},
): Promise<ReviewProvider> {
  assertBenchmarkAuthorization(auth);
  const sandboxExecPath = deps.sandboxExecPath ?? SANDBOX_EXEC_PATH;
  const initialRefusal = sandboxExecRefusal(sandboxExecPath);
  if (initialRefusal !== null) throw new Error(initialRefusal);
  const probe = (deps.probeImpl ?? runSandboxProbe)();
  if (probe.status !== 'restricted') throw new Error(probeRefusal(probe));

  const workDir = resolve(config.provider.workDir);
  const spawnImpl = deps.spawnImpl ?? defaultBenchmarkSpawn;
  const profileBuilder = deps.profileImpl;
  // Seatbelt matches the resolved vnode, so grant and exec the realpath of
  // the running Bun binary, never a symlinked path.
  const bunPath = realpathSync(process.execPath);
  const active = new Set<OmpBenchmarkWorkerHandle>();
  let disposed = false;

  return {
    kind: 'omp',
    async run(request: ProviderJobRequest): Promise<ProviderJobResult> {
      if (disposed) return failedResult('provider is disposed');
      // The precondition can lapse between construction and dispatch (the
      // binary unmounted, permissions changed); refuse this job rather than
      // spawn unsandboxed. Re-probing per job is not free, so the probe stays
      // a construction-time gate and this check stays cheap and deterministic.
      const lapsedRefusal = sandboxExecRefusal(sandboxExecPath);
      if (lapsedRefusal !== null) return failedResult(lapsedRefusal);
      if (
        !Number.isFinite(request.limits.wallTimeMs) ||
        request.limits.wallTimeMs <= 0
      ) {
        return failedResult(
          'wall time limit must be a positive number of milliseconds',
        );
      }
      const selector = config.provider.roles[request.role];
      if (!selector)
        return failedResult(
          `no model selector configured for role ${request.role}`,
        );
      const maxRequests = Number.isFinite(request.limits.maxRequests)
        ? Math.max(0, Math.floor(request.limits.maxRequests))
        : 0;

      mkdirSync(workDir, { recursive: true });
      // Canonicalize the job directory: seatbelt matches literal profile
      // paths against real paths (macOS /var -> /private/var), and the worker
      // must start with a cwd inside a readable profile root.
      const jobDir = realpathSync(mkdtempSync(join(workDir, 'job-')));
      const jobPath = join(jobDir, 'job.json');
      const resultPath = join(jobDir, 'result.json');
      const profilePath = join(jobDir, 'worker-sandbox.sb');
      const tmpDir = join(jobDir, 'tmp');
      let proc: OmpBenchmarkWorkerHandle | undefined;
      try {
        writeFileSync(
          jobPath,
          JSON.stringify({
            request,
            config,
            selector,
            sandbox: {
              kind: 'sandbox-exec',
              authorizedAtIso: auth.authorizedAtIso,
            } satisfies WorkerSandboxIndication,
          }),
          'utf8',
        );

        let profile: {
          readonly profile: string;
          readonly limitations: readonly string[];
        };
        try {
          profile = (profileBuilder ?? buildWorkerSandboxProfile)({
            jobDir,
            // The pinned workspace: node_modules/@oh-my-pi/* lives here.
            workspaceRoot: resolve(import.meta.dir, '..', '..'),
            ompHomeDir: join(homedir(), '.omp'),
            bunPath,
          });
        } catch (error) {
          return failedResult(
            `sandbox profile could not be built: ${
              redactDiagnostic(
                error instanceof Error ? error.message : String(error),
              ) ?? 'unknown error'
            }`,
          );
        }
        if (
          typeof profile.profile !== 'string' ||
          profile.profile.length === 0
        ) {
          return failedResult(
            'sandbox profile could not be built: builder produced no profile text',
          );
        }
        writeFileSync(profilePath, profile.profile, 'utf8');
        mkdirSync(tmpDir, { recursive: true });

        // Worker output is never captured (see the production spawn comment):
        // stdout/stderr are ignored so nothing the SDK prints can reach logs.
        proc = spawnImpl({
          cmd: [
            sandboxExecPath,
            '-f',
            profilePath,
            bunPath,
            REAL_WORKER_PATH,
            jobPath,
            resultPath,
          ],
          // The profile permits reading the job directory only; starting
          // bun anywhere else (for example the parent workDir) fails closed
          // with a current-directory read denial.
          cwd: jobDir,
          env: {
            ...workerEnvironment(),
            TMPDIR: tmpDir,
            TMP: tmpDir,
            TEMP: tmpDir,
          },
        });
        active.add(proc);
        return await awaitWorkerOutcome(proc, resultPath, {
          role: request.role,
          selector: selector.selector,
          wallTimeMs: request.limits.wallTimeMs,
          maxRequests,
        });
      } catch {
        return failedResult(
          'worker process failed',
          proc ? 1 : 0,
          proc !== undefined,
        );
      } finally {
        if (proc) {
          if (proc.exitCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // Already exited.
            }
          }
          active.delete(proc);
        }
        rmSync(jobDir, { recursive: true, force: true });
      }
    },
    async dispose(): Promise<void> {
      disposed = true;
      for (const proc of active) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
      active.clear();
    },
  };
}
