// Stable-dataset publication pointer.
//
// The pointer is a protected publication record, not research. It names one
// explicitly selected dataset revision, the exact already-published and
// verified stable bundle, the methodology and redaction state, and the digest
// of the exact sanitized export bytes. It never selects a branch head, rebuilds
// or bumps the patch bundle, authenticates a reviewer, or performs a network
// call. Everything malformed, contradictory or stale fails closed.
//
// Integration seam: the caller passes the sanitized export's dataset, bundle,
// methodology and redaction facts, plus `PublicExportResult.sha256` over the
// exact export bytes. The pointer records those facts; it does not re-produce
// the export or mutate the release bundle.
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { canonicalJson } from './canonical';

export const PUBLICATION_POINTER_SCHEMA_VERSION = 1 as const;
export const PUBLICATION_POINTER_KIND =
  'insights-stable-dataset-pointer' as const;
export const PUBLICATION_POINTER_OPERATION = 'research-only' as const;

export interface PublicationPointerDatasetDigests {
  readonly observations: string;
  readonly coverage: string;
  readonly registry: string;
  readonly manifest: string;
}

export interface PublicationPointerDataset {
  readonly revision: {
    /** Full 40-hex commit of the selected dataset revision. */
    readonly commit: string;
    readonly digest: string;
  };
  readonly digests: PublicationPointerDatasetDigests;
}

export interface PublicationPointerBundle {
  readonly version: string;
  /** Digest of the exact already-published stable bundle. */
  readonly digest: string;
  readonly channel: 'stable';
  readonly published: true;
  readonly verified: true;
}

export interface PublicationPointerPublication {
  readonly id: string;
  readonly publishedAt: string;
}

export interface PublicationPointerMethodology {
  readonly url: string;
  readonly version: string;
}

export interface PublicationPointerRedaction {
  readonly status: 'complete';
  readonly manifestSha256: string;
  readonly policyVersion: string;
}

export interface PublicationPointerExport {
  /** SHA-256 of the exact sanitized export bytes. */
  readonly sha256: string;
}

export interface PublicationPointerDocument {
  readonly schemaVersion: 1;
  readonly kind: 'insights-stable-dataset-pointer';
  /**
   * Explicitly research-only: the pointer must never claim a bundle release,
   * bump or rebuild.
   */
  readonly operation: 'research-only';
  readonly publication: PublicationPointerPublication;
  readonly dataset: PublicationPointerDataset;
  readonly bundle: PublicationPointerBundle;
  readonly methodology: PublicationPointerMethodology;
  readonly redaction: PublicationPointerRedaction;
  readonly export: PublicationPointerExport;
  /** Null only for the genesis pointer. */
  readonly previousPointerSha256: string | null;
}

export interface PublicationPointerDraft {
  readonly operation: 'research-only';
  readonly publication: PublicationPointerPublication;
  readonly dataset: PublicationPointerDataset;
  readonly bundle: PublicationPointerBundle;
  readonly methodology: PublicationPointerMethodology;
  readonly redaction: PublicationPointerRedaction;
  readonly export: PublicationPointerExport;
}

export interface PublicationPointerBundleExpectation {
  readonly version: string;
  readonly digest: string;
  readonly channel: string;
}

/**
 * External facts the publication boundary pins separately from the pointer.
 * Supplying them makes verification reject a well-formed pointer that names a
 * different revision, digest, bundle, export or predecessor.
 */
export interface PublicationPointerExpectation {
  readonly pointerSha256?: string;
  readonly exportSha256?: string;
  readonly datasetCommit?: string;
  readonly datasetDigest?: string;
  readonly datasetDigests?: PublicationPointerDatasetDigests;
  readonly bundle?: PublicationPointerBundleExpectation;
  /** `null` asserts the pointer is the genesis record. */
  readonly previousPointer?: unknown;
}

export interface PublicationPointerRollback {
  readonly current: unknown;
  /** The immediately previous verified pointer, not an arbitrary older one. */
  readonly previous: unknown;
  readonly publication: PublicationPointerPublication;
  readonly expectedCurrentSha256?: string;
}

export type PublicationPointerErrorCode =
  | 'invalid-document'
  | 'unsupported-schema-version'
  | 'invalid-publication'
  | 'invalid-dataset-revision'
  | 'invalid-dataset-digest'
  | 'dataset-revision-mismatch'
  | 'dataset-digest-mismatch'
  | 'invalid-bundle-identity'
  | 'channel-not-stable'
  | 'bundle-not-published'
  | 'bundle-not-verified'
  | 'bundle-identity-mismatch'
  | 'bundle-change-claimed'
  | 'invalid-methodology'
  | 'missing-redaction'
  | 'redaction-failed'
  | 'invalid-export-digest'
  | 'export-digest-mismatch'
  | 'invalid-previous-pointer'
  | 'previous-pointer-mismatch'
  | 'pointer-digest-mismatch'
  | 'missing-history'
  | 'unsafe-path'
  | 'unsafe-file'
  | 'invalid-pointer-file';

export type PublicationPointerFailure = {
  readonly ok: false;
  readonly code: PublicationPointerErrorCode;
  readonly message: string;
};

export type PublicationPointerSuccess = {
  readonly ok: true;
  readonly document: PublicationPointerDocument;
  /** Canonical JSON bytes of the pointer document, including its newline. */
  readonly json: string;
  /** SHA-256 of exactly `json`. */
  readonly sha256: string;
};

export type PublicationPointerVerification =
  PublicationPointerSuccess | PublicationPointerFailure;

export class PublicationPointerError extends Error {
  readonly code: PublicationPointerErrorCode;

  constructor(code: PublicationPointerErrorCode, message: string) {
    super(message);
    this.name = 'PublicationPointerError';
    this.code = code;
  }
}

function fail(code: PublicationPointerErrorCode, message: string): never {
  throw new PublicationPointerError(code, message);
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

const FULL_REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STABLE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:~-]*$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

const POINTER_KEYS = [
  'schemaVersion',
  'kind',
  'operation',
  'publication',
  'dataset',
  'bundle',
  'methodology',
  'redaction',
  'export',
  'previousPointerSha256',
] as const;
const DRAFT_KEYS = [
  'operation',
  'publication',
  'dataset',
  'bundle',
  'methodology',
  'redaction',
  'export',
] as const;
const PUBLICATION_KEYS = ['id', 'publishedAt'] as const;
const DATASET_KEYS = ['revision', 'digests'] as const;
const REVISION_KEYS = ['commit', 'digest'] as const;
const DIGEST_KEYS = [
  'observations',
  'coverage',
  'registry',
  'manifest',
] as const;
const BUNDLE_KEYS = [
  'version',
  'digest',
  'channel',
  'published',
  'verified',
] as const;
const METHODOLOGY_KEYS = ['url', 'version'] as const;
const REDACTION_KEYS = ['status', 'manifestSha256', 'policyVersion'] as const;
const EXPORT_KEYS = ['sha256'] as const;
const EXPECTATION_KEYS = [
  'pointerSha256',
  'exportSha256',
  'datasetCommit',
  'datasetDigest',
  'datasetDigests',
  'bundle',
  'previousPointer',
] as const;
const BUNDLE_EXPECTATION_KEYS = ['version', 'digest', 'channel'] as const;
const ROLLBACK_KEYS = [
  'current',
  'previous',
  'publication',
  'expectedCurrentSha256',
] as const;
const ROLLBACK_REQUIRED_KEYS = ['current', 'previous', 'publication'] as const;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function objectAt(value: unknown, path: string): Obj {
  if (!isObj(value)) fail('invalid-document', `${path} must be a plain object`);
  return value;
}

function checkKeys(
  value: Obj,
  allowed: readonly string[],
  path: string,
  required: readonly string[] = allowed,
): void {
  const permitted = new Set(allowed);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !permitted.has(key))
      fail('invalid-document', `${path} has an unknown field ${String(key)}`);
  }
  for (const key of required)
    if (!Object.prototype.hasOwnProperty.call(value, key))
      fail('invalid-document', `${path} is missing required field ${key}`);
}

function stringAt(
  value: Obj,
  key: string,
  path: string,
  options: {
    min?: number;
    max?: number;
    pattern?: RegExp;
    nullable?: boolean;
  } = {},
): string | null {
  const raw = value[key];
  if (raw === null && options.nullable) return null;
  if (typeof raw !== 'string')
    fail(
      'invalid-document',
      `${path}.${key} must be a string${options.nullable ? ' or null' : ''}`,
    );
  const min = options.min ?? 1;
  const max = options.max ?? 500;
  if (raw.length < min || raw.length > max)
    fail(
      'invalid-document',
      `${path}.${key} must contain between ${min} and ${max} characters`,
    );
  if (CONTROL.test(raw))
    fail(
      'invalid-document',
      `${path}.${key} must not contain control or bidirectional characters`,
    );
  if (options.pattern !== undefined && !options.pattern.test(raw))
    fail('invalid-document', `${path}.${key} has an invalid format`);
  return raw;
}

function sha256At(
  value: Obj,
  key: string,
  path: string,
  nullable = false,
): string | null {
  return stringAt(value, key, path, {
    min: 64,
    max: 64,
    pattern: SHA256,
    nullable,
  });
}

function boolAt(value: Obj, key: string, path: string): boolean {
  const raw = value[key];
  if (typeof raw !== 'boolean')
    fail('invalid-document', `${path}.${key} must be a boolean`);
  return raw;
}

function timestampAt(value: Obj, key: string, path: string): string {
  const raw = stringAt(value, key, path, {
    min: 20,
    max: 30,
    pattern: TIMESTAMP,
  })!;
  const milliseconds = Date.parse(raw);
  if (!Number.isFinite(milliseconds))
    fail('invalid-publication', `${path}.${key} must be a real timestamp`);
  const canonical = new Date(milliseconds).toISOString();
  if (raw !== canonical && raw !== canonical.replace('.000Z', 'Z'))
    fail(
      'invalid-publication',
      `${path}.${key} must be a canonical UTC timestamp`,
    );
  return raw;
}

function isSafePublicUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048)
    return false;
  if (CONTROL.test(value) || /[\s\\]/.test(value)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  if (CONTROL.test(decoded) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded))
    return false;

  if (value.startsWith('/')) {
    if (value.startsWith('//')) return false;
    for (const segment of value.split('/')) {
      if (segment === '.' || segment === '..') return false;
    }
    return true;
  }

  if (!/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

function parsePublication(input: unknown): PublicationPointerPublication {
  const value = objectAt(input, 'pointer.publication');
  checkKeys(value, PUBLICATION_KEYS, 'pointer.publication');
  const id = stringAt(value, 'id', 'pointer.publication', {
    max: 200,
    pattern: IDENTIFIER,
  })!;
  const publishedAt = timestampAt(value, 'publishedAt', 'pointer.publication');
  return { id, publishedAt };
}

function datasetDigestAt(value: Obj, key: string, path: string): string {
  const raw = stringAt(value, key, path, { max: 100 })!;
  if (!SHA256.test(raw))
    fail('invalid-dataset-digest', `${path}.${key} must be a SHA-256 digest`);
  return raw;
}

function parseDataset(input: unknown): PublicationPointerDataset {
  const value = objectAt(input, 'pointer.dataset');
  checkKeys(value, DATASET_KEYS, 'pointer.dataset');
  const revision = objectAt(value.revision, 'pointer.dataset.revision');
  checkKeys(revision, REVISION_KEYS, 'pointer.dataset.revision');
  const commit = stringAt(revision, 'commit', 'pointer.dataset.revision', {
    max: 100,
  })!;
  if (!FULL_REVISION.test(commit))
    fail(
      'invalid-dataset-revision',
      'pointer.dataset.revision.commit must be a full 40-hex commit',
    );
  const revisionDigest = datasetDigestAt(
    revision,
    'digest',
    'pointer.dataset.revision',
  );

  const digests = objectAt(value.digests, 'pointer.dataset.digests');
  checkKeys(digests, DIGEST_KEYS, 'pointer.dataset.digests');
  return {
    revision: { commit, digest: revisionDigest },
    digests: {
      observations: datasetDigestAt(
        digests,
        'observations',
        'pointer.dataset.digests',
      ),
      coverage: datasetDigestAt(digests, 'coverage', 'pointer.dataset.digests'),
      registry: datasetDigestAt(digests, 'registry', 'pointer.dataset.digests'),
      manifest: datasetDigestAt(digests, 'manifest', 'pointer.dataset.digests'),
    },
  };
}

function parseBundle(input: unknown): PublicationPointerBundle {
  const value = objectAt(input, 'pointer.bundle');
  checkKeys(value, BUNDLE_KEYS, 'pointer.bundle');
  const version = stringAt(value, 'version', 'pointer.bundle', {
    max: 64,
    pattern: STABLE_VERSION,
  })!;
  const digest = stringAt(value, 'digest', 'pointer.bundle', {
    max: 100,
  })!;
  if (!SHA256.test(digest))
    fail(
      'invalid-bundle-identity',
      'pointer.bundle.digest must be a SHA-256 digest',
    );
  const channel = stringAt(value, 'channel', 'pointer.bundle', { max: 32 })!;
  if (channel !== 'stable')
    fail(
      'channel-not-stable',
      'pointer.bundle.channel must be stable for a public research publication',
    );
  const published = boolAt(value, 'published', 'pointer.bundle');
  if (!published)
    fail(
      'bundle-not-published',
      'pointer.bundle.published must assert an already-published bundle',
    );
  const verified = boolAt(value, 'verified', 'pointer.bundle');
  if (!verified)
    fail(
      'bundle-not-verified',
      'pointer.bundle.verified must assert a verified bundle',
    );
  return {
    version,
    digest,
    channel: 'stable',
    published: true,
    verified: true,
  };
}

function parseMethodology(input: unknown): PublicationPointerMethodology {
  const value = objectAt(input, 'pointer.methodology');
  checkKeys(value, METHODOLOGY_KEYS, 'pointer.methodology');
  if (!isSafePublicUrl(value.url))
    fail(
      'invalid-methodology',
      'pointer.methodology.url must be a safe HTTPS or root-relative URL',
    );
  const version = stringAt(value, 'version', 'pointer.methodology', {
    max: 200,
  })!;
  return { url: value.url, version };
}

function parseRedaction(input: unknown): PublicationPointerRedaction {
  const value = objectAt(input, 'pointer.redaction');
  checkKeys(value, REDACTION_KEYS, 'pointer.redaction');
  const status = stringAt(value, 'status', 'pointer.redaction', { max: 32 })!;
  if (status === 'failed')
    fail(
      'redaction-failed',
      'pointer.redaction.status must not be failed for a published pointer',
    );
  if (status !== 'complete')
    fail(
      'missing-redaction',
      'pointer.redaction.status must be complete for a published pointer',
    );
  const manifestSha256 = sha256At(
    value,
    'manifestSha256',
    'pointer.redaction',
  )!;
  const policyVersion = stringAt(value, 'policyVersion', 'pointer.redaction', {
    max: 200,
  })!;
  return { status: 'complete', manifestSha256, policyVersion };
}

function parseExport(input: unknown): PublicationPointerExport {
  const value = objectAt(input, 'pointer.export');
  checkKeys(value, EXPORT_KEYS, 'pointer.export');
  const digest = stringAt(value, 'sha256', 'pointer.export', {
    max: 100,
  })!;
  if (!SHA256.test(digest))
    fail(
      'invalid-export-digest',
      'pointer.export.sha256 must be a SHA-256 digest',
    );
  return { sha256: digest };
}

function parsePointerDocument(input: unknown): PublicationPointerDocument {
  const value = objectAt(input, 'pointer');
  checkKeys(value, POINTER_KEYS, 'pointer');
  if (value.schemaVersion !== PUBLICATION_POINTER_SCHEMA_VERSION)
    fail(
      'unsupported-schema-version',
      `pointer.schemaVersion must equal ${PUBLICATION_POINTER_SCHEMA_VERSION}`,
    );
  if (value.kind !== PUBLICATION_POINTER_KIND)
    fail(
      'invalid-document',
      `pointer.kind must equal ${PUBLICATION_POINTER_KIND}`,
    );
  if (value.operation !== PUBLICATION_POINTER_OPERATION)
    fail(
      'bundle-change-claimed',
      'pointer.operation must be research-only; a pointer may not bump or rebuild the bundle',
    );

  const publication = parsePublication(value.publication);
  const dataset = parseDataset(value.dataset);
  const bundle = parseBundle(value.bundle);
  const methodology = parseMethodology(value.methodology);
  const redaction = parseRedaction(value.redaction);
  const exportDigest = parseExport(value.export);
  const previousPointerSha256 = sha256At(
    value,
    'previousPointerSha256',
    'pointer',
    true,
  );

  return {
    schemaVersion: PUBLICATION_POINTER_SCHEMA_VERSION,
    kind: PUBLICATION_POINTER_KIND,
    operation: PUBLICATION_POINTER_OPERATION,
    publication,
    dataset,
    bundle,
    methodology,
    redaction,
    export: exportDigest,
    previousPointerSha256,
  };
}

function expectationSha256(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA256.test(value))
    fail('invalid-document', `${path} must be a lowercase SHA-256 digest`);
  return value;
}

function applyExpectation(
  document: PublicationPointerDocument,
  digest: string,
  input: PublicationPointerExpectation,
): void {
  if (!isObj(input))
    fail('invalid-document', 'expectation must be a plain object');
  checkKeys(input, EXPECTATION_KEYS, 'expectation', []);

  if (input.pointerSha256 !== undefined) {
    const expected = expectationSha256(
      input.pointerSha256,
      'expectation.pointerSha256',
    );
    if (expected !== digest)
      fail(
        'pointer-digest-mismatch',
        'pointer digest does not match the pinned pointer digest',
      );
  }

  if (input.exportSha256 !== undefined) {
    const expected = expectationSha256(
      input.exportSha256,
      'expectation.exportSha256',
    );
    if (expected !== document.export.sha256)
      fail(
        'export-digest-mismatch',
        'pointer export digest does not match the sanitized export digest',
      );
  }

  if (input.datasetCommit !== undefined) {
    if (
      typeof input.datasetCommit !== 'string' ||
      !FULL_REVISION.test(input.datasetCommit)
    )
      fail(
        'invalid-document',
        'expectation.datasetCommit must be a full 40-hex commit',
      );
    if (input.datasetCommit !== document.dataset.revision.commit)
      fail(
        'dataset-revision-mismatch',
        'pointer dataset commit does not match the selected revision',
      );
  }

  if (input.datasetDigest !== undefined) {
    const expected = expectationSha256(
      input.datasetDigest,
      'expectation.datasetDigest',
    );
    if (expected !== document.dataset.revision.digest)
      fail(
        'dataset-digest-mismatch',
        'pointer dataset digest does not match the selected revision',
      );
  }

  if (input.datasetDigests !== undefined) {
    const expected = objectAt(
      input.datasetDigests,
      'expectation.datasetDigests',
    );
    checkKeys(expected, DIGEST_KEYS, 'expectation.datasetDigests');
    for (const key of DIGEST_KEYS) {
      const component = stringAt(expected, key, 'expectation.datasetDigests', {
        min: 64,
        max: 64,
        pattern: SHA256,
      })!;
      if (component !== document.dataset.digests[key])
        fail(
          'dataset-digest-mismatch',
          `pointer dataset ${key} digest does not match the selected dataset`,
        );
    }
  }

  if (input.bundle !== undefined) {
    const expected = objectAt(input.bundle, 'expectation.bundle');
    checkKeys(expected, BUNDLE_EXPECTATION_KEYS, 'expectation.bundle');
    const version = stringAt(expected, 'version', 'expectation.bundle', {
      max: 64,
      pattern: STABLE_VERSION,
    })!;
    const bundleDigest = sha256At(expected, 'digest', 'expectation.bundle')!;
    const channel = stringAt(expected, 'channel', 'expectation.bundle', {
      max: 32,
    })!;
    if (
      version !== document.bundle.version ||
      bundleDigest !== document.bundle.digest ||
      channel !== document.bundle.channel
    )
      fail(
        'bundle-identity-mismatch',
        'pointer bundle identity does not match the expected published stable bundle',
      );
  }

  if (
    Object.prototype.hasOwnProperty.call(input, 'previousPointer') &&
    input.previousPointer !== undefined
  ) {
    if (input.previousPointer === null) {
      if (document.previousPointerSha256 !== null)
        fail(
          'previous-pointer-mismatch',
          'pointer names a previous pointer but the genesis record was expected',
        );
      return;
    }
    let previousDocument: PublicationPointerDocument;
    try {
      previousDocument = parsePointerDocument(input.previousPointer);
    } catch (error) {
      if (error instanceof PublicationPointerError)
        fail(
          'invalid-previous-pointer',
          `previous pointer is invalid: ${error.message}`,
        );
      throw error;
    }
    const previousDigest = sha256(canonicalJson(previousDocument));
    if (document.previousPointerSha256 === null)
      fail(
        'previous-pointer-mismatch',
        'pointer does not link to the supplied previous pointer',
      );
    if (document.previousPointerSha256 !== previousDigest)
      fail(
        'previous-pointer-mismatch',
        'pointer previous digest does not match the supplied previous pointer',
      );
  }
}

function failure(error: unknown): PublicationPointerFailure {
  if (error instanceof PublicationPointerError)
    return { ok: false, code: error.code, message: error.message };
  return {
    ok: false,
    code: 'invalid-document',
    message: error instanceof Error ? error.message : String(error),
  };
}

function verify(
  parse: () => PublicationPointerSuccess,
): PublicationPointerVerification {
  try {
    return parse();
  } catch (error) {
    return failure(error);
  }
}

/**
 * Structural and identity validation. This authenticates nothing by itself:
 * it verifies that the pointer binds a full revision, the complete dataset
 * component digests, an already-published verified stable bundle, completed
 * redaction, a sanitized export digest and, when supplied, its predecessor.
 */
export function verifyPublicationPointer(
  input: unknown,
  expectation: PublicationPointerExpectation = {},
): PublicationPointerVerification {
  return verify(() => {
    const document = parsePointerDocument(input);
    const json = canonicalJson(document);
    const digest = sha256(json);
    applyExpectation(document, digest, expectation);
    return { ok: true, document, json, sha256: digest };
  });
}

/** Canonical digest of a structurally valid pointer document. */
export function publicationPointerSha256(input: unknown): string {
  const document = parsePointerDocument(input);
  return sha256(canonicalJson(document));
}

/**
 * Create a pointer from explicitly selected facts. The previous pointer, when
 * present, must itself verify; its canonical digest becomes the new pointer's
 * `previousPointerSha256`. No bundle state is derived or changed here.
 */
export function createPublicationPointer(
  draft: unknown,
  options: { readonly previous?: unknown } = {},
): PublicationPointerVerification {
  return verify(() => {
    const root = objectAt(draft, 'pointerDraft');
    checkKeys(root, DRAFT_KEYS, 'pointerDraft');
    const previous = options.previous ?? null;
    let previousPointerSha256: string | null = null;
    if (previous !== null) {
      const previousResult = verifyPublicationPointer(previous);
      if (!previousResult.ok)
        fail(
          previousResult.code,
          `previous pointer is invalid: ${previousResult.message}`,
        );
      previousPointerSha256 = previousResult.sha256;
    }
    const pointer = {
      schemaVersion: PUBLICATION_POINTER_SCHEMA_VERSION,
      kind: PUBLICATION_POINTER_KIND,
      operation: root.operation,
      publication: root.publication,
      dataset: root.dataset,
      bundle: root.bundle,
      methodology: root.methodology,
      redaction: root.redaction,
      export: root.export,
      previousPointerSha256,
    };
    const result = verifyPublicationPointer(pointer, {
      previousPointer: previous,
    });
    if (!result.ok) fail(result.code, result.message);
    return result;
  });
}

/**
 * Re-point the stable pointer at the immediately previous verified revision.
 *
 * The chain is preserved: the rollback itself is a new append-only pointer
 * whose predecessor is the current pointer, while its dataset, bundle,
 * methodology, redaction and export facts are copied from the previous pointer.
 * A missing predecessor, a broken link, a pinned-digest mismatch or an invalid
 * target (including an unverified or unpublished bundle) fails closed.
 */
export function rollbackPublicationPointer(
  input: unknown,
): PublicationPointerVerification {
  return verify(() => {
    const root = objectAt(input, 'rollback');
    checkKeys(root, ROLLBACK_KEYS, 'rollback', ROLLBACK_REQUIRED_KEYS);

    const current = verifyPublicationPointer(root.current);
    if (!current.ok)
      fail(current.code, `current pointer is invalid: ${current.message}`);

    if (root.expectedCurrentSha256 !== undefined) {
      const expected = expectationSha256(
        root.expectedCurrentSha256,
        'rollback.expectedCurrentSha256',
      );
      if (expected !== current.sha256)
        fail(
          'pointer-digest-mismatch',
          'current pointer digest does not match the pinned current digest',
        );
    }

    if (current.document.previousPointerSha256 === null)
      fail(
        'missing-history',
        'current pointer is the genesis record and has no previous revision to roll back to',
      );
    if (root.previous === undefined || root.previous === null)
      fail(
        'missing-history',
        'rollback requires the immediately previous verified pointer',
      );

    const previous = verifyPublicationPointer(root.previous);
    if (!previous.ok)
      fail(previous.code, `rollback target is invalid: ${previous.message}`);

    if (current.document.previousPointerSha256 !== previous.sha256)
      fail(
        'previous-pointer-mismatch',
        'current pointer does not link to the rollback target; history is missing or tampered',
      );

    return createPublicationPointer(
      {
        operation: PUBLICATION_POINTER_OPERATION,
        publication: root.publication,
        dataset: previous.document.dataset,
        bundle: previous.document.bundle,
        methodology: previous.document.methodology,
        redaction: previous.document.redaction,
        export: previous.document.export,
      },
      { previous: current.document },
    );
  });
}

function safeAbsolutePath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096)
    fail('unsafe-path', 'pointer path must be a non-empty absolute path');
  if (path.includes('\0') || CONTROL.test(path))
    fail('unsafe-path', 'pointer path must not contain control characters');
  if (!isAbsolute(path)) fail('unsafe-path', 'pointer path must be absolute');
  if (
    path.split(/[\\/]/u).some((segment) => segment === '.' || segment === '..')
  )
    fail('unsafe-path', 'pointer path must not contain relative segments');
  if (path.endsWith(sep) || path.endsWith('/') || path.endsWith('\\'))
    fail('unsafe-path', 'pointer path must name a file');
  return path;
}

/**
 * Read a pointer file without following a symlink and require canonical JSON.
 * Contract failures are returned; unsafe paths, symlinks and malformed files
 * throw. Nothing is written.
 */
export function readPublicationPointerFile(
  path: string,
  expectation: PublicationPointerExpectation = {},
): PublicationPointerVerification {
  const target = safeAbsolutePath(path);
  const before = lstatSync(target, { throwIfNoEntry: false });
  if (before === undefined)
    fail('invalid-pointer-file', `${target} does not exist`);
  if (before.isSymbolicLink() || !before.isFile())
    fail(
      'unsafe-file',
      `${target} must be a regular file, not a symlink or special file`,
    );

  let text: string;
  const descriptor = openSync(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = fstatSync(descriptor);
    if (opened.isSymbolicLink() || !opened.isFile())
      fail(
        'unsafe-file',
        `${target} must be a regular file, not a symlink or special file`,
      );
    text = readFileSync(descriptor, 'utf8');
  } finally {
    closeSync(descriptor);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    fail('invalid-pointer-file', `${target} is not valid JSON`);
  }
  const result = verifyPublicationPointer(parsed, expectation);
  if (!result.ok) return result;
  if (text !== result.json)
    fail('invalid-pointer-file', `${target} must be stored as canonical JSON`);
  return result;
}

/**
 * Atomically write a verified pointer as canonical JSON with owner-only
 * permissions. Relative paths, symlinked targets and non-regular targets are
 * rejected; the target's parent must be a real directory.
 */
export function writePublicationPointerFile(
  path: string,
  pointer: unknown,
): { readonly path: string; readonly sha256: string; readonly json: string } {
  const result = verifyPublicationPointer(pointer);
  if (!result.ok) fail(result.code, result.message);

  const target = safeAbsolutePath(path);
  const directory = dirname(target);
  const directoryStat = lstatSync(directory, { throwIfNoEntry: false });
  if (
    directoryStat === undefined ||
    directoryStat.isSymbolicLink() ||
    !directoryStat.isDirectory()
  )
    fail(
      'unsafe-path',
      `${directory} must be an existing non-symlink directory`,
    );
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  )
    fail(
      'unsafe-file',
      `${target} must be a regular file, not a symlink or special file`,
    );

  const temporary = join(
    directory,
    `.${basename(target)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const bytes = Buffer.from(result.json, 'utf8');
    let offset = 0;
    while (offset < bytes.length)
      offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;

    const changed = lstatSync(target, { throwIfNoEntry: false });
    if (
      changed !== undefined &&
      (changed.isSymbolicLink() || !changed.isFile())
    )
      fail(
        'unsafe-file',
        'pointer target changed to an unsafe file during the write',
      );
    renameSync(temporary, target);
    chmodSync(target, 0o600);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return { path: target, sha256: result.sha256, json: result.json };
}

const usage = `Usage: bun scripts/insights/publication-pointer.ts verify --pointer <path> [options]
       bun scripts/insights/publication-pointer.ts create --config <path> --output <path> [--previous <path>]

  verify:
    --pointer <path>         Pointer document to verify (required)
    --previous <path>        Immediately previous pointer for chain verification
    --expected-sha256 <hex>  Pinned SHA-256 of the pointer document
    --export-sha256 <hex>    Pinned sanitized export SHA-256

  create:
    --config <path>          Canonical JSON pointer draft (required)
    --output <path>          Explicit absolute pointer output path (required)
    --previous <path>        Immediately previous verified pointer (optional)

  --help                     Show this help

verify reads only. create validates the draft and its predecessor, then writes
canonical owner-only JSON atomically. No default paths, network, credentials or
bundle mutation. Exit codes: 0 success, 1 rejected or usage.`;

function readCanonicalJsonFile(path: string, label: string): unknown {
  const target = safeAbsolutePath(path);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined)
    fail('invalid-pointer-file', `${label} does not exist`);
  if (stat.isSymbolicLink() || !stat.isFile())
    fail('unsafe-file', `${label} must be a regular file, not a symlink`);
  const text = readFileSync(target, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    fail('invalid-pointer-file', `${label} is not valid JSON`);
  }
  try {
    if (text !== canonicalJson(parsed))
      fail('invalid-pointer-file', `${label} must be stored as canonical JSON`);
  } catch (error) {
    if (error instanceof PublicationPointerError) throw error;
    fail(
      'invalid-pointer-file',
      `${label} is not a canonical JSON document: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parsed;
}

function parseArguments(argv: string[]): {
  pointer: string;
  previous?: string;
  expectation: PublicationPointerExpectation;
} {
  if (argv[0] !== undefined && argv[0] !== 'verify' && !argv[0].startsWith('-'))
    fail('invalid-document', `unknown command ${argv[0]}`);
  const args = argv[0] === 'verify' ? argv.slice(1) : argv;
  let pointer: string | undefined;
  let previous: string | undefined;
  let pointerSha256: string | undefined;
  let exportSha256: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    if (
      argument === '--pointer' ||
      argument === '--previous' ||
      argument === '--expected-sha256' ||
      argument === '--export-sha256'
    ) {
      const value = args[++index];
      if (value === undefined || value.startsWith('--'))
        fail('invalid-document', `${argument} requires a value`);
      if (argument === '--pointer') pointer = value;
      else if (argument === '--previous') previous = value;
      else if (argument === '--expected-sha256') pointerSha256 = value;
      else exportSha256 = value;
      continue;
    }
    fail('invalid-document', `unknown argument ${argument}`);
  }
  if (pointer === undefined) fail('invalid-document', '--pointer is required');
  return {
    pointer,
    previous,
    expectation: {
      ...(pointerSha256 === undefined ? {} : { pointerSha256 }),
      ...(exportSha256 === undefined ? {} : { exportSha256 }),
    },
  };
}

function parseCreateArguments(argv: string[]): {
  config: string;
  output: string;
  previous?: string;
} {
  if (argv[0] !== 'create')
    fail('invalid-document', 'create requires the create command');
  const args = argv.slice(1);
  let config: string | undefined;
  let output: string | undefined;
  let previous: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    if (
      argument === '--config' ||
      argument === '--output' ||
      argument === '--previous'
    ) {
      const value = args[++index];
      if (value === undefined || value.startsWith('--'))
        fail('invalid-document', `${argument} requires a value`);
      if (argument === '--config') config = value;
      else if (argument === '--output') output = value;
      else previous = value;
      continue;
    }
    fail('invalid-document', `unknown argument ${argument}`);
  }
  if (config === undefined)
    fail('invalid-document', 'create requires --config');
  if (output === undefined)
    fail('invalid-document', 'create requires --output');
  const outputTarget = safeAbsolutePath(output);
  if (resolve(outputTarget) === resolve(config))
    fail('unsafe-path', 'pointer output must differ from the draft config');
  if (previous !== undefined && resolve(outputTarget) === resolve(previous))
    fail('unsafe-path', 'pointer output must differ from the previous pointer');
  return { config, output, previous };
}

function createFromCli(argv: string[]): void {
  const options = parseCreateArguments(argv);
  const draft = readCanonicalJsonFile(options.config, 'pointer config');
  const previous =
    options.previous === undefined
      ? undefined
      : readPublicationPointerFile(options.previous);
  if (previous !== undefined && !previous.ok)
    fail(previous.code, `previous pointer is invalid: ${previous.message}`);
  const created = createPublicationPointer(
    draft,
    previous === undefined ? {} : { previous: previous.document },
  );
  if (!created.ok) fail(created.code, created.message);
  const written = writePublicationPointerFile(options.output, created.document);
  console.log(
    canonicalJson({
      ok: true,
      path: written.path,
      sha256: written.sha256,
      previousPointerSha256: created.document.previousPointerSha256,
    }),
  );
}

if (import.meta.main) {
  try {
    if (process.argv[2] === 'create') {
      createFromCli(process.argv.slice(2));
    } else {
      const options = parseArguments(process.argv.slice(2));
      let expectation = options.expectation;
      if (options.previous !== undefined) {
        const previous = readPublicationPointerFile(options.previous);
        if (!previous.ok)
          fail(
            previous.code,
            `previous pointer is invalid: ${previous.message}`,
          );
        expectation = { ...expectation, previousPointer: previous.document };
      }
      const result = readPublicationPointerFile(options.pointer, expectation);
      if (!result.ok) {
        console.error(result.message);
        process.exitCode = 1;
      } else {
        console.log(
          canonicalJson({
            ok: true,
            sha256: result.sha256,
            dataset: result.document.dataset,
            bundle: result.document.bundle,
            export: result.document.export,
            previousPointerSha256: result.document.previousPointerSha256,
          }),
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
