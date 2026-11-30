import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalJson } from './canonical';
import { validateResearch } from './inventory';
import type { ValidationReport } from './inventory';

const usage =
  'Usage: bun scripts/insights/ci-inventory.ts --metadata <path> --dataset <path> ' +
  '[--manifest <path>] [--enforce-changed --base <40-hex-commit>] ' +
  '[--historical-metadata <sha256>=<path> ...]';
const authorizationLimitation =
  'Authenticated baseline and enforcement policy, trusted current source and release bindings, fingerprint freshness inputs, and target-bound carry-forward review are not integrated; this report cannot establish a gate.';

/** Stable process exit codes: 0 clean, 1 blocking inconsistency, 2 usage. */
const exitCode = { clean: 0, blocking: 1, usage: 2 } as const;

class UsageError extends Error {}

interface ManifestTarget {
  id: string;
  packageName: string;
  version: string;
  sourceRevision: string;
  metadataSha256: string | null;
}

interface EnforcementDiagnostic {
  code: string;
  targetId: string | null;
  packageName: string | null;
  version: string | null;
  message: string;
  remediation: string;
}

interface EnforcementReport {
  base: string;
  manifest: string;
  changedTargets: Array<{
    id: string;
    packageName: string;
    version: string;
    sourceRevision: string;
    metadataSha256: string | null;
    baseSourceRevision: string | null;
    baseMetadataSha256: string | null;
    status: 'research-present' | 'research-missing' | 'not-in-metadata';
  }>;
  blocking: number;
  ok: boolean;
  diagnostics: EnforcementDiagnostic[];
}

class EnforcementFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly remediation: string,
  ) {
    super(message);
  }
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.isWellFormed();
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseManifest(bytes: Uint8Array, label: string): ManifestTarget[] {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new EnforcementFailure(
      'INS_ENFORCE_MANIFEST_INVALID',
      `${label} is not valid UTF-8 JSON.`,
      'Regenerate the backfill manifest with insights:discover --write.',
    );
  }
  if (
    !object(value) ||
    value.kind !== 'insights-backfill-manifest' ||
    !Array.isArray(value.targets)
  )
    throw new EnforcementFailure(
      'INS_ENFORCE_MANIFEST_INVALID',
      `${label} is not an insights-backfill-manifest with a targets array.`,
      'Regenerate the backfill manifest with insights:discover --write.',
    );
  const seen = new Set<string>();
  const rawTargets: unknown[] = value.targets;
  return rawTargets.map((entry, index) => {
    if (!object(entry))
      throw new EnforcementFailure(
        'INS_ENFORCE_MANIFEST_INVALID',
        `${label} target ${index} is not an object.`,
        'Regenerate the backfill manifest with insights:discover --write.',
      );
    const { id, packageName, version, sourceRevision, metadataSha256 } = entry;
    const validDigest =
      metadataSha256 === null ||
      metadataSha256 === undefined ||
      (typeof metadataSha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(metadataSha256));
    if (
      !text(id) ||
      !text(packageName) ||
      !text(version) ||
      typeof sourceRevision !== 'string' ||
      !/^[0-9a-f]{40}$/.test(sourceRevision) ||
      !validDigest
    )
      throw new EnforcementFailure(
        'INS_ENFORCE_MANIFEST_INVALID',
        `${label} target ${index} lacks a valid id, packageName, version, sourceRevision or metadataSha256.`,
        'Regenerate the backfill manifest with insights:discover --write.',
      );
    if (seen.has(id))
      throw new EnforcementFailure(
        'INS_ENFORCE_MANIFEST_INVALID',
        `${label} contains duplicate target id ${id}.`,
        'Regenerate the backfill manifest with insights:discover --write.',
      );
    seen.add(id);
    return {
      id,
      packageName,
      version,
      sourceRevision,
      metadataSha256:
        typeof metadataSha256 === 'string' ? metadataSha256 : null,
    };
  });
}

/** Resolve symlinks when the path exists; keep the absolute form otherwise. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function readBaseManifest(base: string, manifestPath: string): Uint8Array {
  let root: string;
  try {
    root = canonicalPath(
      execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    );
  } catch {
    throw new EnforcementFailure(
      'INS_ENFORCE_GIT_UNAVAILABLE',
      'Changed-target enforcement needs a Git checkout to read the base manifest.',
      'Run the command inside the repository checkout or drop --enforce-changed.',
    );
  }
  // Canonicalize both sides: on macOS a temp checkout under /var is reported
  // as /private/var by Git, and a textual prefix check would reject a
  // manifest that is genuinely inside the repository.
  const path = relative(root, canonicalPath(manifestPath));
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path))
    throw new EnforcementFailure(
      'INS_ENFORCE_MANIFEST_INVALID',
      `Manifest ${manifestPath} is outside the repository ${root}.`,
      'Pass the repository-relative insights/historical/backfill-manifest.json.',
    );
  try {
    return execFileSync('git', ['show', `${base}:${path}`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new EnforcementFailure(
      'INS_ENFORCE_BASE_MISSING',
      `Base manifest ${path} does not exist at ${base}; enforcement cannot classify changed targets and fails closed.`,
      'Fetch the full base commit (fetch-depth: 0) or regenerate the manifest at the merge base.',
    );
  }
}

function enforceChangedTargets(options: {
  base: string;
  manifestPath: string;
  report: ValidationReport;
}): EnforcementReport {
  const report: EnforcementReport = {
    base: options.base,
    manifest: options.manifestPath,
    changedTargets: [],
    blocking: 0,
    ok: false,
    diagnostics: [],
  };
  let current: ManifestTarget[];
  let base: ManifestTarget[];
  try {
    if (!existsSync(options.manifestPath))
      throw new EnforcementFailure(
        'INS_ENFORCE_MANIFEST_MISSING',
        `Current backfill manifest ${options.manifestPath} is missing; changed targets cannot be classified.`,
        'Regenerate the backfill manifest with insights:discover --write.',
      );
    current = parseManifest(
      readFileSync(options.manifestPath),
      options.manifestPath,
    );
    base = parseManifest(
      readBaseManifest(options.base, options.manifestPath),
      `${options.base}:${options.manifestPath}`,
    );
  } catch (error) {
    const failure =
      error instanceof EnforcementFailure
        ? error
        : new EnforcementFailure(
            'INS_ENFORCE_MANIFEST_INVALID',
            error instanceof Error ? error.message : String(error),
            'Regenerate the backfill manifest with insights:discover --write.',
          );
    report.blocking = 1;
    report.diagnostics.push({
      code: failure.code,
      targetId: null,
      packageName: null,
      version: null,
      message: failure.message,
      remediation: failure.remediation,
    });
    return report;
  }
  const baseById = new Map(base.map((target) => [target.id, target]));
  const metadataTargets = new Set(
    options.report.inventory.targets.map((target) =>
      JSON.stringify([target.packageName, target.version]),
    ),
  );
  const missingResearch = new Set(
    options.report.diagnostics
      .filter((diagnostic) => diagnostic.code === 'INS004')
      .map((diagnostic) =>
        JSON.stringify([diagnostic.packageName, diagnostic.version]),
      ),
  );
  for (const target of current) {
    const before = baseById.get(target.id);
    const changed =
      before === undefined ||
      before.sourceRevision !== target.sourceRevision ||
      before.metadataSha256 !== target.metadataSha256;
    if (!changed) continue;
    const key = JSON.stringify([target.packageName, target.version]);
    const status = !metadataTargets.has(key)
      ? 'not-in-metadata'
      : missingResearch.has(key)
        ? 'research-missing'
        : 'research-present';
    report.changedTargets.push({
      id: target.id,
      packageName: target.packageName,
      version: target.version,
      sourceRevision: target.sourceRevision,
      metadataSha256: target.metadataSha256,
      baseSourceRevision: before?.sourceRevision ?? null,
      baseMetadataSha256: before?.metadataSha256 ?? null,
      status,
    });
    if (status === 'research-missing')
      report.diagnostics.push({
        code: 'INS_ENFORCE_CHANGED_TARGET_RESEARCH_MISSING',
        targetId: target.id,
        packageName: target.packageName,
        version: target.version,
        message: `Changed target ${target.id} (${target.packageName} ${target.version}) has no accepted version-specific research; sourceRevision ${target.sourceRevision} and metadataSha256 ${target.metadataSha256 ?? 'null'} differ from the base manifest.`,
        remediation:
          'Add version-specific evidence and an independent accepted decision for this exact target, then rerun.',
      });
  }
  report.blocking = report.diagnostics.length;
  report.ok = report.blocking === 0;
  return report;
}

function main(): void {
  const args = process.argv.slice(2);
  const paths = new Map<string, string>();
  const historicalPaths = new Map<string, string>();
  let enforceChanged = false;
  for (let i = 0; i < args.length;) {
    const option = args[i];
    if (option === '--enforce-changed') {
      if (enforceChanged) throw new UsageError(usage);
      enforceChanged = true;
      i += 1;
      continue;
    }
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new UsageError(usage);
    if (option === '--historical-metadata') {
      const separator = value.indexOf('=');
      const digest = value.slice(0, separator);
      const path = value.slice(separator + 1);
      if (separator < 0 || !/^[0-9a-f]{64}(?![\s\S])/.test(digest) || !path)
        throw new Error(
          '--historical-metadata must be <lowercase sha256>=<path>',
        );
      if (historicalPaths.has(digest))
        throw new Error(`Duplicate historical metadata digest: ${digest}`);
      historicalPaths.set(digest, path);
    } else {
      if (
        (option !== '--metadata' &&
          option !== '--dataset' &&
          option !== '--manifest' &&
          option !== '--base') ||
        paths.has(option)
      )
        throw new UsageError(usage);
      paths.set(option, value);
    }
    i += 2;
  }
  const metadata = paths.get('--metadata');
  const dataset = paths.get('--dataset');
  if (!metadata || !dataset) throw new UsageError(usage);
  const base = paths.get('--base');
  if (enforceChanged && !base) throw new UsageError(usage);
  if (base && !enforceChanged) throw new UsageError(usage);
  if (base !== undefined && !/^[0-9a-f]{40}$/.test(base))
    throw new UsageError(
      '--base must be a full lowercase 40-hex commit; enforcement fails closed.',
    );
  const manifestPath =
    paths.get('--manifest') ??
    join(dataset, 'historical', 'backfill-manifest.json');
  const historicalMetadata = new Map<string, Uint8Array>();
  for (const [digest, path] of historicalPaths) {
    const bytes = readFileSync(path);
    if (createHash('sha256').update(bytes).digest('hex') !== digest)
      throw new Error(`Historical metadata does not match digest: ${digest}`);
    historicalMetadata.set(digest, bytes);
  }

  const report = validateResearch({
    datasetRoot: dataset,
    metadataBytes: readFileSync(metadata),
    freshness: 'fresh-compiled',
    historicalMetadata,
  });
  const errors = report.diagnostics.filter(
    (diagnostic) => diagnostic.severity === 'error',
  ).length;
  const warnings = report.diagnostics.filter(
    (diagnostic) => diagnostic.severity === 'warning',
  ).length;
  const warningStageBlockingErrors = report.diagnostics.filter(
    (diagnostic) =>
      diagnostic.severity === 'error' &&
      !(
        diagnostic.code === 'INS014' &&
        diagnostic.packageName === null &&
        diagnostic.version === null &&
        diagnostic.message === authorizationLimitation
      ),
  ).length;
  const enforcement =
    enforceChanged && base !== undefined
      ? enforceChangedTargets({ base, manifestPath, report })
      : null;
  process.stdout.write(
    canonicalJson({
      stage: enforcement
        ? 'changed-target-enforcement'
        : 'pre-baseline-inventory',
      limitations:
        'Warning-stage inventory only: the global INS014 authorization error remains an error and is excluded only from warning-stage blocking errors. INS014 remains blocking for normal commands. No baseline, policy, research, provenance, freshness, or publication eligibility is authenticated or accepted by this command; metadata freshness is caller-labelled.' +
        (enforcement
          ? ' Changed-target enforcement only compares manifest target revisions to the supplied base commit; it does not authenticate the base, the manifest or the research it finds.'
          : ''),
      errors,
      warnings,
      warningStageBlockingErrors,
      ...(enforcement ? { enforcement } : {}),
      report,
    }),
  );
  if (warningStageBlockingErrors || (enforcement !== null && !enforcement.ok))
    process.exitCode = exitCode.blocking;
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `insights pre-baseline inventory: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode =
    error instanceof UsageError ? exitCode.usage : exitCode.blocking;
}
