import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson } from './canonical';
import { validateResearch } from './inventory';

const usage =
  'Usage: bun scripts/insights/ci-inventory.ts --metadata <path> --dataset <path> [--historical-metadata <sha256>=<path> ...]';
const authorizationLimitation =
  'Authenticated baseline and enforcement policy, trusted current source and release bindings, fingerprint freshness inputs, and target-bound carry-forward review are not integrated; this report cannot establish a gate.';

function main(): void {
  const args = process.argv.slice(2);
  const paths = new Map<string, string>();
  const historicalPaths = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(usage);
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
        (option !== '--metadata' && option !== '--dataset') ||
        paths.has(option)
      )
        throw new Error(usage);
      paths.set(option, value);
    }
  }
  const metadata = paths.get('--metadata');
  const dataset = paths.get('--dataset');
  if (!metadata || !dataset) throw new Error(usage);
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
  process.stdout.write(
    canonicalJson({
      stage: 'pre-baseline-inventory',
      limitations:
        'Warning-stage inventory only: the global INS014 authorization error remains an error and is excluded only from warning-stage blocking errors. INS014 remains blocking for normal commands. No baseline, policy, research, provenance, freshness, or publication eligibility is authenticated or accepted by this command; metadata freshness is caller-labelled.',
      errors,
      warnings,
      warningStageBlockingErrors,
      report,
    }),
  );
  if (warningStageBlockingErrors) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `insights pre-baseline inventory: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
