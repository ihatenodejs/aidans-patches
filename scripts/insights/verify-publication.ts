// Verify a research-only publication pair before release or deployment.
//
// This is a read-only gate. It checks the protected pointer, the exact
// canonical sanitized export, the pointer/export digest binding, the dataset
// and stable bundle identity, and optional predecessor linkage. It does not
// deploy, publish, approve, or call a provider/network.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  validatePublicResearchExport,
  type PublicResearchExport,
} from '../../site/src/data/insights';
import { canonicalJson } from './canonical';
import { readPublicationPointerFile } from './publication-pointer';
import type {
  PublicationPointerDocument,
  PublicationPointerVerification,
} from './publication-pointer';

class VerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicationVerificationError';
  }
}

function fail(message: string): never {
  throw new VerificationError(message);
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

function readCanonical(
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

export interface VerifyPublicationInput {
  readonly pointerPath: string;
  readonly exportPath: string;
  readonly previousPointerPath?: string;
  readonly expectedDatasetCommit?: string;
  readonly expectedBundleDigest?: string;
  readonly expectedBundleVersion?: string;
}

export interface VerifiedPublication {
  readonly pointerPath: string;
  readonly pointerSha256: string;
  readonly exportPath: string;
  readonly exportSha256: string;
  readonly dataset: PublicResearchExport['dataset'];
  readonly bundle: PublicResearchExport['bundle'];
  readonly methodology: PublicResearchExport['methodology'];
  readonly redaction: PublicResearchExport['redaction'];
  readonly findings: number;
  readonly previousPointerSha256: string | null;
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * Verify an exact pointer/export pair and its optional predecessor. The caller
 * must supply any expectation that pins a different dataset or bundle.
 */
export function verifyPublication(
  input: VerifyPublicationInput,
): VerifiedPublication {
  if (input === null || typeof input !== 'object')
    fail('verification input must be an object');
  const pointerPath = absolutePath(input.pointerPath, 'pointerPath');
  const exportPath = absolutePath(input.exportPath, 'exportPath');
  if (pointerPath === exportPath)
    fail('pointer and export must be distinct files');

  let previous: PublicationPointerVerification | undefined;
  if (input.previousPointerPath !== undefined) {
    const previousPath = absolutePath(
      input.previousPointerPath,
      'previousPointerPath',
    );
    const read = readPublicationPointerFile(previousPath);
    if (!read.ok) fail(`previous pointer is invalid: ${read.message}`);
    previous = read;
  }
  const pointer = readPublicationPointerFile(
    pointerPath,
    previous === undefined ? {} : { previousPointer: previous.document },
  );
  if (!pointer.ok) fail(`pointer is invalid: ${pointer.message}`);
  if (previous === undefined && pointer.document.previousPointerSha256 !== null)
    fail(
      'pointer has a predecessor; --previous is required for chain verification',
    );

  const exportFile = readCanonical(exportPath, 'sanitized export');
  const validation = validatePublicResearchExport(exportFile.parsed);
  if (!validation.ok)
    fail(
      `sanitized export does not satisfy the public contract (${validation.code}): ` +
        validation.problems.join('; '),
    );
  const exported: PublicResearchExport = validation.data;
  const exportSha256 = sha256(exportFile.text);
  const document: PublicationPointerDocument = pointer.document;
  if (document.export.sha256 !== exportSha256)
    fail('pointer export digest does not match the sanitized export bytes');
  for (const key of [
    'dataset',
    'bundle',
    'methodology',
    'redaction',
  ] as const) {
    if (!same(document[key], exported[key]))
      fail(`pointer ${key} does not match the sanitized export`);
  }
  if (
    input.expectedDatasetCommit !== undefined &&
    document.dataset.revision.commit !== input.expectedDatasetCommit
  )
    fail('dataset commit does not match the expected revision');
  if (
    input.expectedBundleDigest !== undefined &&
    document.bundle.digest !== input.expectedBundleDigest
  )
    fail('bundle digest does not match the expected stable bundle');
  if (
    input.expectedBundleVersion !== undefined &&
    document.bundle.version !== input.expectedBundleVersion
  )
    fail('bundle version does not match the expected stable bundle');

  return {
    pointerPath,
    pointerSha256: pointer.sha256,
    exportPath,
    exportSha256,
    dataset: document.dataset,
    bundle: document.bundle,
    methodology: document.methodology,
    redaction: document.redaction,
    findings: exported.findings.length,
    previousPointerSha256: document.previousPointerSha256,
  };
}

const usage = `Usage: bun scripts/insights/verify-publication.ts \\
  --pointer <pointer.json> --export <sanitized-export.json> \\
  [--previous <pointer.json>] \\
  [--expected-dataset-commit <40-hex>] \\
  [--expected-bundle-digest <sha256>] \\
  [--expected-bundle-version <stable-version>]

Read-only: verifies the exact canonical export, pointer digest/facts, stable
bundle, dataset revision and optional predecessor. No deployment, publication,
approval, provider or network action.`;

function parseArgs(argv: string[]): VerifyPublicationInput {
  let pointerPath: string | undefined;
  let exportPath: string | undefined;
  let previousPointerPath: string | undefined;
  let expectedDatasetCommit: string | undefined;
  let expectedBundleDigest: string | undefined;
  let expectedBundleVersion: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--'))
      fail(`${argument} requires a value`);
    if (argument === '--pointer') pointerPath = value;
    else if (argument === '--export') exportPath = value;
    else if (argument === '--previous') previousPointerPath = value;
    else if (argument === '--expected-dataset-commit')
      expectedDatasetCommit = value;
    else if (argument === '--expected-bundle-digest')
      expectedBundleDigest = value;
    else if (argument === '--expected-bundle-version')
      expectedBundleVersion = value;
    else fail(`unknown argument ${argument}`);
  }
  if (pointerPath === undefined) fail('--pointer is required');
  if (exportPath === undefined) fail('--export is required');
  return {
    pointerPath,
    exportPath,
    ...(previousPointerPath === undefined ? {} : { previousPointerPath }),
    ...(expectedDatasetCommit === undefined ? {} : { expectedDatasetCommit }),
    ...(expectedBundleDigest === undefined ? {} : { expectedBundleDigest }),
    ...(expectedBundleVersion === undefined ? {} : { expectedBundleVersion }),
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        verifyPublication(parseArgs(process.argv.slice(2))),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
