// Research-only publication pointer writer.
//
// This command consumes an already-produced sanitized public export, validates
// it against the site contract, and writes only the protected stable-dataset
// pointer. It does not build the export, call a provider, deploy the site, bump
// the patch bundle, or write the site file by default.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  validatePublicResearchExport,
  type PublicResearchExport,
} from '../../site/src/data/insights';
import { canonicalJson } from './canonical';
import {
  createPublicationPointer,
  readPublicationPointerFile,
  writePublicationPointerFile,
} from './publication-pointer';
import type {
  PublicationPointerDraft,
  PublicationPointerVerification,
} from './publication-pointer';

class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishError';
  }
}

function fail(message: string): never {
  throw new PublishError(message);
}

function absolutePath(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    value.includes('\0') ||
    !isAbsolute(value)
  )
    fail(`${label} must be an absolute, non-empty path`);
  if (value.split(/[\\/]/u).some((part) => part === '.' || part === '..'))
    fail(`${label} must not contain relative segments`);
  return resolve(value);
}

function readCanonicalJson(
  path: string,
  label: string,
): {
  readonly text: string;
  readonly parsed: unknown;
} {
  const target = absolutePath(path, label);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) fail(`${label} does not exist`);
  if (stat.isSymbolicLink() || !stat.isFile())
    fail(`${label} must be a regular file, not a symlink`);
  const text = readFileSync(target, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    fail(`${label} is not valid JSON`);
  }
  if (text !== canonicalJson(parsed))
    fail(`${label} must be stored as canonical JSON`);
  return { text, parsed };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface PublishInsightsInput {
  readonly exportPath: string;
  readonly publicationId: string;
  readonly publishedAt: string;
  readonly outputPath: string;
  readonly previousPointerPath?: string;
}

export interface PublishInsightsResult {
  readonly exportPath: string;
  readonly outputPath: string;
  readonly exportSha256: string;
  readonly pointerSha256: string;
  readonly previousPointerSha256: string | null;
}

/**
 * Validate a canonical sanitized export and write only its protected pointer.
 * The export is never rewritten, deployed, or copied into the site tree.
 */
export function publishInsights(
  input: PublishInsightsInput,
): PublishInsightsResult {
  if (input === null || typeof input !== 'object')
    fail('publish input must be an object');
  const exportPath = absolutePath(input.exportPath, 'exportPath');
  const outputPath = absolutePath(input.outputPath, 'outputPath');
  if (exportPath === outputPath)
    fail('pointer output must differ from the sanitized export');
  const exportFile = readCanonicalJson(exportPath, 'sanitized export');
  const validation = validatePublicResearchExport(exportFile.parsed);
  if (!validation.ok)
    fail(
      `sanitized export does not satisfy the public contract (${validation.code}): ` +
        validation.problems.join('; '),
    );
  const exported: PublicResearchExport = validation.data;

  let previous: PublicationPointerVerification | undefined;
  if (input.previousPointerPath !== undefined) {
    const pointerPath = absolutePath(
      input.previousPointerPath,
      'previousPointerPath',
    );
    if (pointerPath === outputPath)
      fail('pointer output must differ from the previous pointer');
    const read = readPublicationPointerFile(pointerPath);
    if (!read.ok) fail(`previous pointer is invalid: ${read.message}`);
    previous = read;
  }

  const draft: PublicationPointerDraft = {
    operation: 'research-only',
    publication: {
      id: input.publicationId,
      publishedAt: input.publishedAt,
    },
    dataset: exported.dataset,
    bundle: exported.bundle,
    methodology: exported.methodology,
    redaction: exported.redaction,
    export: { sha256: sha256(exportFile.text) },
  };
  const created = createPublicationPointer(
    draft,
    previous === undefined ? {} : { previous: previous.document },
  );
  if (!created.ok) fail(created.message);
  const written = writePublicationPointerFile(outputPath, created.document);
  return {
    exportPath,
    outputPath: written.path,
    exportSha256: draft.export.sha256,
    pointerSha256: written.sha256,
    previousPointerSha256: created.document.previousPointerSha256,
  };
}

const usage = `Usage: bun scripts/insights/publish-insights.ts \\
  --export <sanitized-export.json> \\
  --publication-id <id> \\
  --published-at <ISO-8601> \\
  --output <pointer.json> \\
  [--previous <pointer.json>]

Validates the exact canonical sanitized export against the site contract and
writes only the protected research-only pointer. It does not deploy, publish to
the site, rebuild or bump the patch bundle, call a provider, or use the network.`;

function parseArgs(argv: string[]): PublishInsightsInput {
  let exportPath: string | undefined;
  let publicationId: string | undefined;
  let publishedAt: string | undefined;
  let outputPath: string | undefined;
  let previousPointerPath: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--'))
      fail(`${argument} requires a value`);
    if (argument === '--export') exportPath = value;
    else if (argument === '--publication-id') publicationId = value;
    else if (argument === '--published-at') publishedAt = value;
    else if (argument === '--output') outputPath = value;
    else if (argument === '--previous') previousPointerPath = value;
    else fail(`unknown argument ${argument}`);
  }
  if (exportPath === undefined) fail('--export is required');
  if (publicationId === undefined) fail('--publication-id is required');
  if (publishedAt === undefined) fail('--published-at is required');
  if (outputPath === undefined) fail('--output is required');
  return {
    exportPath,
    publicationId,
    publishedAt,
    outputPath,
    ...(previousPointerPath === undefined ? {} : { previousPointerPath }),
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        publishInsights(parseArgs(process.argv.slice(2))),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
