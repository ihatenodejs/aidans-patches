// Local, operator-invoked reviewer signing service.
//
// This module is a service boundary, not a network daemon. It loads a protected
// JSON configuration, keeps the Ed25519 signing key and append-only run records
// in an owner-only operator state directory, and exposes explicit operations:
// authorize a reviewer, record an authenticated run, issue one signed
// attestation for that run, export a canonical Gate 2 records snapshot, and
// verify an attestation against an exported snapshot.
//
// It never invents authenticated execution. A run can only be recorded against
// a stored authorization whose reviewer enrollment is active and whose
// dataset/task scope matches the reviewed run. Issuance recomputes the stored
// reviewed bytes and refuses any mismatch. Gate 2 must consume the exported
// records, never a caller-supplied boolean.
//
// No provider or network call is made. No key material is logged. All paths are
// explicit: the configuration names them, the CLI never supplies a default, and
// exports are written only inside the protected state directory.

import { createHash, createPrivateKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { canonicalJson } from './canonical';
import { verifyReviewerAttestation } from './reviewer-attestation';
import type { ReviewerSignatureCheck } from './reviewer-attestation';
import {
  authorizeReviewerDecision,
  validateGate2Records,
} from './reviewer-attestation-gate2';
import type {
  Gate2AuthorizationRecord,
  Gate2Outcome,
  Gate2Records,
  Gate2RunRecord,
  Gate2ServiceRecord,
} from './reviewer-attestation-gate2';
import {
  issueReviewerAttestation,
  validateReviewerAttestationPayload,
} from './reviewer-attestation-issuer';
import type {
  ReviewerAttestationBindings,
  ReviewerAttestationEnvelope,
  ReviewerAttestationPayload,
} from './reviewer-attestation-issuer';
import {
  assertCanonicalTime,
  assertDigest,
  assertExactObject,
  assertIdentifier,
  assertRevision,
  assertStringList,
  findReviewerEnrollment,
  reviewerEnrollmentState,
  reviewerScopeCovers,
  toReviewerVerifierPolicy,
  validateReviewerTrustPolicy,
} from './reviewer-attestation-trust';
import type {
  ReviewerAttestationVerdict,
  ReviewerTrustPolicy,
} from './reviewer-attestation-trust';

/** Configuration file keys; `configPath` is internal and never accepted here. */
const CONFIG_KEYS = [
  'kind',
  'version',
  'serviceId',
  'serviceCredentialId',
  'serviceNotBefore',
  'serviceNotAfter',
  'sqlitePath',
  'stateDirectory',
  'privateKeyFile',
  'trustPolicyFile',
  'datasetRevision',
] as const;

export interface ReviewerServiceConfig {
  readonly kind: 'insights-reviewer-service-config';
  readonly version: 1;
  readonly serviceId: string;
  readonly serviceCredentialId: string;
  readonly serviceNotBefore: string;
  readonly serviceNotAfter: string;
  readonly sqlitePath: string;
  readonly stateDirectory: string;
  readonly privateKeyFile: string;
  readonly trustPolicyFile: string;
  readonly datasetRevision: string;
  /** Absolute path of the protected configuration file that produced this. */
  readonly configPath: string;
}

export interface ReviewerServiceIdentityInput {
  readonly principal: string;
  readonly credentialId: string;
  readonly keyId: string;
}

export interface ReviewerServiceAuthorizeInput {
  readonly authorizationId: string;
  readonly reviewer: ReviewerServiceIdentityInput;
  readonly taskKeys: readonly string[];
  readonly notBefore: string;
  readonly notAfter: string;
  /** Caller-supplied trusted time; the service never reads the system clock. */
  readonly at: string;
}

export interface ReviewerServiceAuthorInput {
  readonly principal: string;
  readonly credentialId: string;
}

export interface ReviewerServiceReviewedInputs {
  readonly packet: Uint8Array;
  readonly proposal: Uint8Array;
  readonly config: Uint8Array;
  readonly promptPolicy: Uint8Array;
  readonly schemaPolicy: Uint8Array;
  readonly toolPolicy: Uint8Array;
}

export interface ReviewerServiceRunInput {
  readonly runId: string;
  readonly invocationId: string;
  readonly authorizationId: string;
  readonly status: Gate2RunRecord['status'];
  readonly reviewer: ReviewerServiceIdentityInput;
  readonly author: ReviewerServiceAuthorInput;
  readonly taskKey: string;
  readonly recordId: string;
  readonly scopeFingerprint: string;
  readonly evidenceIds: readonly string[];
  readonly modelId: string;
  readonly providerId: string;
  readonly verdict: ReviewerAttestationVerdict;
  readonly startedAt: string;
  readonly authenticatedAt: string;
  readonly completedAt: string;
  readonly now: string;
  readonly reviewed: ReviewerServiceReviewedInputs;
}

export interface ReviewerServiceIssueInput {
  readonly runId: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly now: string;
}

export interface ReviewerServiceIssued {
  readonly runId: string;
  readonly envelope: ReviewerAttestationEnvelope;
  readonly bindings: ReviewerAttestationBindings;
  readonly envelopeSha256: string;
}

export interface ReviewerServiceExport {
  readonly path: string;
  readonly sha256: string;
  readonly records: Gate2Records;
}

export interface ReviewerServiceVerification {
  readonly signature: ReviewerSignatureCheck;
  readonly payload: ReviewerAttestationPayload;
  readonly gate2: Gate2Outcome;
  readonly authorized: boolean;
}

export type ReviewerServiceErrorCode =
  | 'usage'
  | 'config-invalid'
  | 'config-unreadable'
  | 'config-insecure'
  | 'store-invalid'
  | 'conflict'
  | 'rejected';

/** Failure with a safe message; never contains key material or secret bytes. */
export class ReviewerServiceError extends Error {
  readonly code: ReviewerServiceErrorCode;

  constructor(code: ReviewerServiceErrorCode, message: string) {
    super(message);
    this.name = 'ReviewerServiceError';
    this.code = code;
  }
}

const AUTH_INPUT_KEYS = [
  'authorizationId',
  'reviewer',
  'taskKeys',
  'notBefore',
  'notAfter',
  'at',
] as const;
const REVIEWER_IDENTITY_KEYS = ['principal', 'credentialId', 'keyId'] as const;
const AUTHOR_KEYS = ['principal', 'credentialId'] as const;
const REVIEWED_KEYS = [
  'packet',
  'proposal',
  'config',
  'promptPolicy',
  'schemaPolicy',
  'toolPolicy',
] as const;
const RUN_INPUT_KEYS = [
  'runId',
  'invocationId',
  'authorizationId',
  'status',
  'reviewer',
  'author',
  'taskKey',
  'recordId',
  'scopeFingerprint',
  'evidenceIds',
  'modelId',
  'providerId',
  'verdict',
  'startedAt',
  'authenticatedAt',
  'completedAt',
  'now',
  'reviewed',
] as const;
const ISSUE_INPUT_KEYS = ['runId', 'issuedAt', 'expiresAt', 'now'] as const;
const VERIFY_INPUT_KEYS = [
  'config',
  'runId',
  'envelope',
  'records',
  'now',
] as const;

const REVIEWED_INPUT_KINDS = [
  ['packet', 'packetSha256'],
  ['proposal', 'proposalSha256'],
  ['config', 'configSha256'],
  ['prompt-policy', 'promptPolicySha256'],
  ['schema-policy', 'schemaPolicySha256'],
  ['tool-policy', 'toolPolicySha256'],
] as const;

type ReviewedInputKind = (typeof REVIEWED_INPUT_KINDS)[number][0];

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const MAX_POLICY_BYTES = 1024 * 1024;
const MAX_REVIEWED_BYTES = 16 * 1024 * 1024;
const MAX_ENVELOPE_BYTES = 1024 * 1024;
const MAX_RECORDS_BYTES = 16 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;

const SCHEMA_VERSION = 1;
const STORE_TABLES = [
  'reviewer_service_schema',
  'reviewer_services',
  'reviewer_authorizations',
  'reviewer_runs',
  'reviewer_run_inputs',
  'reviewer_attestations',
] as const;
const STORE_COLUMNS: Record<(typeof STORE_TABLES)[number], readonly string[]> =
  {
    reviewer_service_schema: ['version'],
    reviewer_services: ['service_id', 'record_json', 'record_digest'],
    reviewer_authorizations: [
      'authorization_id',
      'record_json',
      'record_digest',
    ],
    reviewer_runs: ['run_id', 'invocation_id', 'record_json', 'record_digest'],
    reviewer_run_inputs: ['run_id', 'input_kind', 'sha256', 'bytes'],
    reviewer_attestations: [
      'attestation_id',
      'run_id',
      'envelope_json',
      'envelope_digest',
    ],
  };

const STORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS reviewer_service_schema (
  version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_services (
  service_id TEXT PRIMARY KEY,
  record_json TEXT NOT NULL,
  record_digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_authorizations (
  authorization_id TEXT PRIMARY KEY,
  record_json TEXT NOT NULL,
  record_digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_runs (
  run_id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL UNIQUE,
  record_json TEXT NOT NULL,
  record_digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviewer_run_inputs (
  run_id TEXT NOT NULL,
  input_kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (run_id, input_kind)
);
CREATE TABLE IF NOT EXISTS reviewer_attestations (
  attestation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  envelope_digest TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS reviewer_services_append_only_update
BEFORE UPDATE ON reviewer_services
BEGIN SELECT RAISE(ABORT, 'reviewer service records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_services_append_only_delete
BEFORE DELETE ON reviewer_services
BEGIN SELECT RAISE(ABORT, 'reviewer service records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_authorizations_append_only_update
BEFORE UPDATE ON reviewer_authorizations
BEGIN SELECT RAISE(ABORT, 'reviewer authorizations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_authorizations_append_only_delete
BEFORE DELETE ON reviewer_authorizations
BEGIN SELECT RAISE(ABORT, 'reviewer authorizations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_runs_append_only_update
BEFORE UPDATE ON reviewer_runs
BEGIN SELECT RAISE(ABORT, 'reviewer runs are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_runs_append_only_delete
BEFORE DELETE ON reviewer_runs
BEGIN SELECT RAISE(ABORT, 'reviewer runs are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_run_inputs_append_only_update
BEFORE UPDATE ON reviewer_run_inputs
BEGIN SELECT RAISE(ABORT, 'reviewer run inputs are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_run_inputs_append_only_delete
BEFORE DELETE ON reviewer_run_inputs
BEGIN SELECT RAISE(ABORT, 'reviewer run inputs are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_attestations_append_only_update
BEFORE UPDATE ON reviewer_attestations
BEGIN SELECT RAISE(ABORT, 'reviewer attestations are append-only'); END;
CREATE TRIGGER IF NOT EXISTS reviewer_attestations_append_only_delete
BEFORE DELETE ON reviewer_attestations
BEGIN SELECT RAISE(ABORT, 'reviewer attestations are append-only'); END;
`;

interface StoredRow {
  record_json: string;
  record_digest: string;
}

interface StoredInputRow {
  input_kind: string;
  sha256: string;
  bytes: Uint8Array;
}

function fail(code: ReviewerServiceErrorCode, message: string): never {
  throw new ReviewerServiceError(code, message);
}

function uid(): number {
  const value = process.getuid?.();
  if (value === undefined)
    fail('config-unreadable', 'owner checks require a POSIX user id');
  return value;
}

function decodeUtf8(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
  } catch {
    return fail('config-invalid', `${label} must be valid UTF-8`);
  }
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Read an absolute regular file without following symlinks, verifying owner
 * and mode before and after the read. `privateOnly` requires owner-only access.
 */
function readProtectedFile(
  path: string,
  label: string,
  maximum: number,
  privateOnly: boolean,
): Buffer {
  if (!isAbsolute(path))
    fail('config-insecure', `${label} path must be absolute`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      fail('config-insecure', `${label} must not be a symbolic link`);
    return fail(
      'config-unreadable',
      `${label} must be a readable regular file`,
    );
  }
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.uid !== uid() ||
      info.nlink !== 1 ||
      info.size > maximum ||
      (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0
    )
      return fail(
        'config-insecure',
        `${label} must be an owner-only regular file with no extra links`,
      );
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(fd);
    if (
      offset !== info.size ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs ||
      after.mode !== info.mode ||
      after.uid !== info.uid ||
      after.nlink !== info.nlink
    )
      fail('config-insecure', `${label} changed while it was read`);
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function assertStateDirectory(path: string): void {
  if (!isAbsolute(path))
    fail('config-insecure', 'stateDirectory must be absolute');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) fail('config-unreadable', 'stateDirectory does not exist');
  if (info.isSymbolicLink() || !info.isDirectory())
    fail('config-insecure', 'stateDirectory must be a real directory');
  if (info.uid !== uid() || (info.mode & 0o077) !== 0)
    fail(
      'config-insecure',
      'stateDirectory must be owned by the operator with owner-only permissions',
    );
}

function requirePath(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    !value.isWellFormed() ||
    value.includes('\0') ||
    !isAbsolute(value)
  )
    fail('config-invalid', `${label} must be an absolute path`);
  return value;
}

function parseConfigObject(
  input: unknown,
): Omit<ReviewerServiceConfig, 'configPath'> {
  const value = assertExactObject(
    input,
    CONFIG_KEYS,
    'reviewer service config',
  );
  if (value.kind !== 'insights-reviewer-service-config' || value.version !== 1)
    fail('config-invalid', 'Invalid reviewer service config kind or version');
  assertIdentifier(value.serviceId, 'serviceId');
  assertIdentifier(value.serviceCredentialId, 'serviceCredentialId');
  const notBefore = assertCanonicalTime(
    value.serviceNotBefore,
    'serviceNotBefore',
  );
  const notAfter = assertCanonicalTime(
    value.serviceNotAfter,
    'serviceNotAfter',
  );
  if (notAfter <= notBefore)
    fail('config-invalid', 'serviceNotAfter must follow serviceNotBefore');
  assertRevision(value.datasetRevision, 'datasetRevision');
  const stateDirectory = requirePath(value.stateDirectory, 'stateDirectory');
  const sqlitePath = requirePath(value.sqlitePath, 'sqlitePath');
  if (dirname(resolve(sqlitePath)) !== resolve(stateDirectory))
    fail(
      'config-insecure',
      'sqlitePath must be a direct child of stateDirectory',
    );
  return {
    kind: 'insights-reviewer-service-config',
    version: 1,
    serviceId: value.serviceId,
    serviceCredentialId: value.serviceCredentialId,
    serviceNotBefore: value.serviceNotBefore as string,
    serviceNotAfter: value.serviceNotAfter as string,
    sqlitePath,
    stateDirectory,
    privateKeyFile: requirePath(value.privateKeyFile, 'privateKeyFile'),
    trustPolicyFile: requirePath(value.trustPolicyFile, 'trustPolicyFile'),
    datasetRevision: value.datasetRevision,
  };
}

function loadTrustPolicyFile(path: string): ReviewerTrustPolicy {
  const bytes = readProtectedFile(path, 'trust policy', MAX_POLICY_BYTES, true);
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(bytes, 'trust policy'));
  } catch (error) {
    if (error instanceof ReviewerServiceError) throw error;
    fail('config-invalid', 'trust policy must contain valid JSON');
  }
  try {
    return validateReviewerTrustPolicy(parsed);
  } catch (error) {
    fail(
      'config-invalid',
      `trust policy is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function loadSigningKey(path: string): KeyObject {
  const bytes = readProtectedFile(path, 'private key', MAX_KEY_BYTES, true);
  const pem = decodeUtf8(bytes, 'private key');
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    fail('config-invalid', 'private key must be a PEM Ed25519 private key');
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
    fail('config-invalid', 'private key must be a PEM Ed25519 private key');
  return key;
}

function serviceRecordFromConfig(
  config: ReviewerServiceConfig,
): Gate2ServiceRecord {
  return {
    kind: 'insights-review-service',
    version: 1,
    serviceId: config.serviceId,
    credentialId: config.serviceCredentialId,
    notBefore: config.serviceNotBefore,
    notAfter: config.serviceNotAfter,
    revokedAt: null,
  };
}

/**
 * Load and validate the protected service configuration. The private key and
 * trust policy are opened and validated here; the key is discarded immediately
 * and only reloaded for an issuance operation.
 */
export function loadReviewerServiceConfig(
  configPath: string,
): ReviewerServiceConfig {
  if (!isAbsolute(configPath))
    fail('config-insecure', 'config path must be absolute');
  const bytes = readProtectedFile(
    configPath,
    'service config',
    MAX_CONFIG_BYTES,
    true,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(bytes, 'service config'));
  } catch (error) {
    if (error instanceof ReviewerServiceError) throw error;
    fail('config-invalid', 'service config must contain valid JSON');
  }
  const config: ReviewerServiceConfig = {
    ...parseConfigObject(parsed),
    configPath,
  };
  assertStateDirectory(config.stateDirectory);
  loadSigningKey(config.privateKeyFile);
  loadTrustPolicyFile(config.trustPolicyFile);
  return config;
}

function validateConfig(configInput: unknown): ReviewerServiceConfig {
  const value = assertExactObject(
    configInput,
    [...CONFIG_KEYS, 'configPath'],
    'reviewer service config',
  );
  const { configPath: configPathValue, ...configValues } = value;
  const config: ReviewerServiceConfig = {
    ...parseConfigObject(configValues),
    configPath: requirePath(configPathValue, 'configPath'),
  };
  assertStateDirectory(config.stateDirectory);
  return config;
}

function validateReviewerIdentity(
  input: unknown,
  label: string,
): ReviewerServiceIdentityInput {
  const value = assertExactObject(input, REVIEWER_IDENTITY_KEYS, label);
  assertIdentifier(value.principal, `${label} principal`);
  assertIdentifier(value.credentialId, `${label} credentialId`);
  assertIdentifier(value.keyId, `${label} keyId`);
  return {
    principal: value.principal,
    credentialId: value.credentialId,
    keyId: value.keyId,
  };
}

function validateAuthorIdentity(input: unknown): ReviewerServiceAuthorInput {
  const value = assertExactObject(input, AUTHOR_KEYS, 'author identity');
  assertIdentifier(value.principal, 'author principal');
  assertIdentifier(value.credentialId, 'author credentialId');
  return { principal: value.principal, credentialId: value.credentialId };
}

function validateReviewedBytes(input: unknown, label: string): Uint8Array {
  if (!(input instanceof Uint8Array))
    fail('rejected', `${label} must be exact byte content`);
  if (input.length === 0) fail('rejected', `${label} must not be empty`);
  if (input.length > MAX_REVIEWED_BYTES)
    fail('rejected', `${label} exceeds the reviewed input size limit`);
  return input;
}

function sameIdentity(
  left: ReviewerServiceIdentityInput,
  right: ReviewerServiceIdentityInput,
): boolean {
  return (
    left.principal === right.principal &&
    left.credentialId === right.credentialId &&
    left.keyId === right.keyId
  );
}

function openDatabase(config: ReviewerServiceConfig): Database {
  const sqlitePath = resolve(config.sqlitePath);
  if (dirname(sqlitePath) !== resolve(config.stateDirectory))
    fail(
      'config-insecure',
      'sqlitePath must be a direct child of stateDirectory',
    );
  const existing = lstatSync(sqlitePath, { throwIfNoEntry: false });
  if (existing) {
    if (
      existing.isSymbolicLink() ||
      !existing.isFile() ||
      existing.uid !== uid() ||
      existing.nlink !== 1 ||
      (existing.mode & 0o077) !== 0
    )
      fail(
        'config-insecure',
        'sqlitePath must be an owner-only regular file with no extra links',
      );
  } else {
    let fd: number;
    try {
      fd = openSync(
        sqlitePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
    } catch {
      fail('config-unreadable', 'sqlitePath could not be created');
    }
    closeSync(fd);
  }
  let db: Database;
  try {
    db = new Database(sqlitePath);
  } catch {
    fail('store-invalid', 'reviewer service store could not be opened');
  }
  try {
    db.run('PRAGMA foreign_keys = ON');
    db.run('PRAGMA busy_timeout = 5000');
    db.run('PRAGMA journal_mode = DELETE');
    const migrate = db.transaction(() => {
      db.run(STORE_SCHEMA);
      const existingVersion = db
        .query<{ version: number }, []>(
          'SELECT version FROM reviewer_service_schema',
        )
        .get();
      if (existingVersion === null || existingVersion === undefined)
        db.run('INSERT INTO reviewer_service_schema (version) VALUES (?)', [
          SCHEMA_VERSION,
        ]);
      else if (existingVersion.version !== SCHEMA_VERSION)
        fail(
          'store-invalid',
          `reviewer service store schema ${existingVersion.version} is not supported`,
        );
    });
    migrate.immediate();
    for (const table of STORE_TABLES) {
      const columns = new Set(
        db
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map((column) => column.name),
      );
      const expected = STORE_COLUMNS[table];
      if (
        columns.size !== expected.length ||
        expected.some((column) => !columns.has(column))
      )
        fail(
          'store-invalid',
          'reviewer service store schema is incompatible; refusing to use it',
        );
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export class ReviewerService {
  private readonly config: ReviewerServiceConfig;
  private readonly db: Database;

  private constructor(config: ReviewerServiceConfig, db: Database) {
    this.config = config;
    this.db = db;
  }

  static open(configInput: unknown): ReviewerService {
    const config = validateConfig(configInput);
    loadTrustPolicyFile(config.trustPolicyFile);
    loadSigningKey(config.privateKeyFile);
    const db = openDatabase(config);
    const service = new ReviewerService(config, db);
    try {
      service.initializeServiceIdentity();
    } catch (error) {
      db.close();
      throw error;
    }
    return service;
  }

  close(): void {
    this.db.close();
  }

  private initializeServiceIdentity(): void {
    const rows = this.db
      .query<
        { service_id: string; record_json: string; record_digest: string },
        []
      >('SELECT service_id, record_json, record_digest FROM reviewer_services')
      .all();
    if (rows.length > 1)
      fail(
        'store-invalid',
        'reviewer service store contains multiple identities',
      );
    if (rows.length === 1) {
      const row = rows[0]!;
      if (row.service_id !== this.config.serviceId)
        fail(
          'conflict',
          'reviewer service store belongs to a different service identity',
        );
      const stored = this.readStoredRecord(row, 'service identity');
      const expected = serviceRecordFromConfig(this.config);
      if (canonicalJson(stored) !== canonicalJson(expected))
        fail(
          'conflict',
          'reviewer service store identity does not match the configuration',
        );
      return;
    }
    const record = serviceRecordFromConfig(this.config);
    this.insertRecord(
      'reviewer_services',
      ['service_id', 'record_json', 'record_digest'],
      [
        record.serviceId,
        canonicalJson(record),
        sha256Hex(canonicalJson(record)),
      ],
      'service identity',
    );
  }

  private trustPolicy(): ReviewerTrustPolicy {
    return loadTrustPolicyFile(this.config.trustPolicyFile);
  }

  private readStoredRecord(row: StoredRow, label: string): unknown {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.record_json);
    } catch {
      fail('store-invalid', `Stored ${label} is not valid JSON`);
    }
    let canonical: string;
    try {
      canonical = canonicalJson(parsed);
    } catch {
      fail('store-invalid', `Stored ${label} is not a canonical JSON value`);
    }
    if (
      canonical !== row.record_json ||
      sha256Hex(row.record_json) !== row.record_digest
    )
      fail('store-invalid', `Stored ${label} failed its integrity check`);
    return parsed;
  }

  private snapshot(): Gate2Records {
    const services = this.db
      .query<StoredRow, []>(
        'SELECT record_json, record_digest FROM reviewer_services ORDER BY service_id',
      )
      .all()
      .map((row) => this.readStoredRecord(row, 'service identity'));
    const authorizations = this.db
      .query<StoredRow, []>(
        'SELECT record_json, record_digest FROM reviewer_authorizations ORDER BY authorization_id',
      )
      .all()
      .map((row) => this.readStoredRecord(row, 'authorization'));
    const runs = this.db
      .query<StoredRow, []>(
        'SELECT record_json, record_digest FROM reviewer_runs ORDER BY run_id',
      )
      .all()
      .map((row) => this.readStoredRecord(row, 'run'));
    try {
      return validateGate2Records({
        kind: 'insights-reviewer-gate2-records',
        version: 1,
        trustPolicy: this.trustPolicy(),
        services,
        authorizations,
        runs,
      });
    } catch (error) {
      if (error instanceof ReviewerServiceError) throw error;
      fail(
        'store-invalid',
        `Reviewer service records are invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private insertRecord(
    table: string,
    columns: readonly string[],
    values: readonly (string | number | Uint8Array)[],
    label: string,
  ): void {
    if (columns.length !== values.length)
      fail('store-invalid', 'Internal record shape mismatch');
    try {
      this.db.run(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns
          .map(() => '?')
          .join(', ')})`,
        values as never,
      );
    } catch {
      fail('conflict', `${label} conflicts with an existing record`);
    }
  }

  /** Authorize one enrolled reviewer identity for a dataset/task scope. */
  authorizeReviewer(input: unknown): Gate2AuthorizationRecord {
    const value = assertExactObject(
      input,
      AUTH_INPUT_KEYS,
      'reviewer authorization request',
    );
    assertIdentifier(value.authorizationId, 'authorizationId');
    const reviewer = validateReviewerIdentity(
      value.reviewer,
      'reviewer identity',
    );
    const taskKeys = assertStringList(
      value.taskKeys,
      'authorization taskKeys',
      assertIdentifier,
    );
    const notBefore = assertCanonicalTime(value.notBefore, 'notBefore');
    const notAfter = assertCanonicalTime(value.notAfter, 'notAfter');
    const at = assertCanonicalTime(value.at, 'at');
    if (notAfter <= notBefore)
      fail('rejected', 'Authorization notAfter must follow notBefore');
    if (at < notBefore || at >= notAfter)
      fail('rejected', 'Authorization time is outside its validity');
    if (reviewer.credentialId === this.config.serviceCredentialId)
      fail('rejected', 'Reviewer credential is the service credential');

    const policy = this.trustPolicy();
    const enrollment = findReviewerEnrollment(
      policy,
      reviewer.principal,
      reviewer.keyId,
    );
    if (!enrollment) fail('rejected', 'Reviewer key is not enrolled');
    if (enrollment.credentialId !== reviewer.credentialId)
      fail('rejected', 'Reviewer credential does not match the enrollment');
    if (reviewerEnrollmentState(enrollment, value.at as string) !== 'active')
      fail('rejected', 'Reviewer enrollment is not active');
    if (
      notBefore < Date.parse(enrollment.notBefore) ||
      notAfter > Date.parse(enrollment.notAfter)
    )
      fail(
        'rejected',
        'Authorization exceeds the reviewer enrollment validity',
      );
    for (const taskKey of taskKeys) {
      if (
        !reviewerScopeCovers(enrollment, this.config.datasetRevision, taskKey)
      )
        fail(
          'rejected',
          'Reviewer enrollment does not cover the dataset/task scope',
        );
    }

    const existing = this.snapshot();
    if (
      existing.authorizations.some(
        (authorization) =>
          authorization.authorizationId === value.authorizationId,
      )
    )
      fail('conflict', 'Authorization already exists');

    const record: Gate2AuthorizationRecord = {
      kind: 'insights-reviewer-authorization',
      version: 1,
      authorizationId: value.authorizationId,
      serviceId: this.config.serviceId,
      reviewer,
      datasetRevision: this.config.datasetRevision,
      taskKeys,
      notBefore: value.notBefore as string,
      notAfter: value.notAfter as string,
      revokedAt: null,
    };
    const text = canonicalJson(record);
    this.insertRecord(
      'reviewer_authorizations',
      ['authorization_id', 'record_json', 'record_digest'],
      [record.authorizationId, text, sha256Hex(text)],
      'Authorization',
    );
    return record;
  }

  /** Record one authenticated review invocation and its exact reviewed bytes. */
  recordRun(input: unknown): Gate2RunRecord {
    const value = assertExactObject(
      input,
      RUN_INPUT_KEYS,
      'reviewer run request',
    );
    assertIdentifier(value.runId, 'runId');
    assertIdentifier(value.invocationId, 'invocationId');
    assertIdentifier(value.authorizationId, 'authorizationId');
    if (
      value.status !== 'completed' &&
      value.status !== 'failed' &&
      value.status !== 'cancelled'
    )
      fail('rejected', 'Invalid run status');
    const reviewer = validateReviewerIdentity(
      value.reviewer,
      'reviewer identity',
    );
    const author = validateAuthorIdentity(value.author);
    assertIdentifier(value.taskKey, 'taskKey');
    assertIdentifier(value.recordId, 'recordId');
    assertDigest(value.scopeFingerprint, 'scopeFingerprint');
    const evidenceIds = assertStringList(
      value.evidenceIds,
      'evidenceIds',
      assertIdentifier,
    );
    assertIdentifier(value.modelId, 'modelId');
    assertIdentifier(value.providerId, 'providerId');
    if (
      value.verdict !== 'accept' &&
      value.verdict !== 'reject' &&
      value.verdict !== 'defer'
    )
      fail('rejected', 'Invalid verdict');
    const startedAt = assertCanonicalTime(value.startedAt, 'startedAt');
    const authenticatedAt = assertCanonicalTime(
      value.authenticatedAt,
      'authenticatedAt',
    );
    const completedAt = assertCanonicalTime(value.completedAt, 'completedAt');
    const now = assertCanonicalTime(value.now, 'now');
    if (startedAt > authenticatedAt || authenticatedAt > completedAt)
      fail('rejected', 'Run timestamps are out of order');
    if (completedAt > now) fail('rejected', 'Run completion is in the future');

    const reviewed = assertExactObject(
      value.reviewed,
      REVIEWED_KEYS,
      'reviewed inputs',
    );
    const bytes = {
      packet: validateReviewedBytes(reviewed.packet, 'reviewed packet'),
      proposal: validateReviewedBytes(reviewed.proposal, 'reviewed proposal'),
      config: validateReviewedBytes(reviewed.config, 'reviewed config'),
      promptPolicy: validateReviewedBytes(
        reviewed.promptPolicy,
        'reviewed prompt policy',
      ),
      schemaPolicy: validateReviewedBytes(
        reviewed.schemaPolicy,
        'reviewed schema policy',
      ),
      toolPolicy: validateReviewedBytes(
        reviewed.toolPolicy,
        'reviewed tool policy',
      ),
    };
    const digests = {
      packetSha256: sha256Hex(bytes.packet),
      proposalSha256: sha256Hex(bytes.proposal),
      configSha256: sha256Hex(bytes.config),
      promptPolicySha256: sha256Hex(bytes.promptPolicy),
      schemaPolicySha256: sha256Hex(bytes.schemaPolicy),
      toolPolicySha256: sha256Hex(bytes.toolPolicy),
    };

    const records = this.snapshot();
    const authorization = records.authorizations.find(
      (candidate) => candidate.authorizationId === value.authorizationId,
    );
    if (!authorization) fail('rejected', 'Run authorization record is missing');
    if (authorization.serviceId !== this.config.serviceId)
      fail('rejected', 'Authorization belongs to a different service');
    if (authorization.datasetRevision !== this.config.datasetRevision)
      fail('rejected', 'Authorization dataset scope mismatch');
    if (authorization.revokedAt !== null)
      fail('rejected', 'Reviewer authorization is revoked');
    if (!authorization.taskKeys.includes(value.taskKey))
      fail('rejected', 'Authorization task scope mismatch');
    if (!sameIdentity(authorization.reviewer, reviewer))
      fail('rejected', 'Authorization reviewer identity mismatch');
    if (
      authenticatedAt < Date.parse(authorization.notBefore) ||
      completedAt >= Date.parse(authorization.notAfter)
    )
      fail('rejected', 'Run is outside the authorization validity');

    const policy = this.trustPolicy();
    const enrollment = findReviewerEnrollment(
      policy,
      reviewer.principal,
      reviewer.keyId,
    );
    if (!enrollment) fail('rejected', 'Reviewer key is not enrolled');
    if (enrollment.credentialId !== reviewer.credentialId)
      fail('rejected', 'Reviewer credential does not match the enrollment');
    if (
      reviewerEnrollmentState(enrollment, value.authenticatedAt as string) !==
        'active' ||
      reviewerEnrollmentState(enrollment, value.now as string) !== 'active'
    )
      fail('rejected', 'Reviewer enrollment is not active');
    if (
      authenticatedAt < Date.parse(enrollment.notBefore) ||
      completedAt >= Date.parse(enrollment.notAfter)
    )
      fail('rejected', 'Run is outside the reviewer enrollment validity');
    if (
      !reviewerScopeCovers(
        enrollment,
        this.config.datasetRevision,
        value.taskKey,
      )
    )
      fail(
        'rejected',
        'Reviewer enrollment does not cover the dataset/task scope',
      );
    if (!enrollment.allowedModelIds.includes(value.modelId))
      fail('rejected', 'Reviewer model is not authorized');
    if (!enrollment.allowedConfigSha256.includes(digests.configSha256))
      fail('rejected', 'Reviewer configuration is not authorized');

    if (reviewer.credentialId === this.config.serviceCredentialId)
      fail('rejected', 'Reviewer credential is the service credential');
    if (author.principal === reviewer.principal)
      fail('rejected', 'Author and reviewer principals are the same');
    if (author.credentialId === reviewer.credentialId)
      fail('rejected', 'Author and reviewer credentials are the same');
    if (author.credentialId === this.config.serviceCredentialId)
      fail('rejected', 'Author credential is the service credential');
    if (
      policy.enrollments.some(
        (candidate) =>
          (candidate.principal === author.principal ||
            candidate.credentialId === author.credentialId) &&
          reviewerScopeCovers(
            candidate,
            this.config.datasetRevision,
            value.taskKey,
          ),
      )
    )
      fail(
        'rejected',
        'Author identity also holds reviewer authority for this scope',
      );

    if (
      records.runs.some(
        (run) =>
          run.runId === value.runId || run.invocationId === value.invocationId,
      )
    )
      fail('conflict', 'Run or invocation already exists');

    const record: Gate2RunRecord = {
      kind: 'insights-reviewer-run',
      version: 1,
      runId: value.runId,
      invocationId: value.invocationId,
      authorizationId: value.authorizationId,
      serviceId: this.config.serviceId,
      serviceCredentialId: this.config.serviceCredentialId,
      startedAt: value.startedAt as string,
      authenticatedAt: value.authenticatedAt as string,
      completedAt: value.completedAt as string,
      status: value.status,
      reviewer,
      author,
      datasetRevision: this.config.datasetRevision,
      taskKey: value.taskKey,
      recordId: value.recordId,
      scopeFingerprint: value.scopeFingerprint as string,
      packetSha256: digests.packetSha256,
      proposalSha256: digests.proposalSha256,
      evidenceIds,
      modelId: value.modelId,
      configSha256: digests.configSha256,
      promptPolicySha256: digests.promptPolicySha256,
      schemaPolicySha256: digests.schemaPolicySha256,
      toolPolicySha256: digests.toolPolicySha256,
      providerId: value.providerId,
      verdict: value.verdict,
    };
    const text = canonicalJson(record);
    const transaction = this.db.transaction(() => {
      this.insertRecord(
        'reviewer_runs',
        ['run_id', 'invocation_id', 'record_json', 'record_digest'],
        [record.runId, record.invocationId, text, sha256Hex(text)],
        'Run',
      );
      for (const [kind, digestKey] of REVIEWED_INPUT_KINDS) {
        this.db.run(
          'INSERT INTO reviewer_run_inputs (run_id, input_kind, sha256, bytes) VALUES (?, ?, ?, ?)',
          [record.runId, kind, record[digestKey], bytes[inputKey(kind)]],
        );
      }
    });
    try {
      transaction.immediate();
    } catch (error) {
      if (error instanceof ReviewerServiceError) throw error;
      fail('conflict', 'Run conflicts with an existing record');
    }
    return record;
  }

  private storedInputs(run: Gate2RunRecord): ReviewerServiceReviewedInputs {
    const rows = this.db
      .query<StoredInputRow, [string]>(
        'SELECT input_kind, sha256, bytes FROM reviewer_run_inputs WHERE run_id = ? ORDER BY input_kind',
      )
      .all(run.runId);
    if (rows.length !== REVIEWED_INPUT_KINDS.length)
      fail('store-invalid', 'Stored reviewed inputs are incomplete');
    const seen = new Set<string>();
    const byKind = new Map<string, StoredInputRow>();
    for (const row of rows) {
      if (seen.has(row.input_kind))
        fail('store-invalid', 'Stored reviewed inputs contain duplicates');
      seen.add(row.input_kind);
      byKind.set(row.input_kind, row);
    }
    const resolved: Record<ReviewedInputKind, Uint8Array> = {} as Record<
      ReviewedInputKind,
      Uint8Array
    >;
    for (const [kind, digestKey] of REVIEWED_INPUT_KINDS) {
      const row = byKind.get(kind);
      if (!row) fail('store-invalid', 'Stored reviewed inputs are incomplete');
      if (
        row.sha256 !== run[digestKey] ||
        sha256Hex(row.bytes) !== run[digestKey]
      )
        fail(
          'store-invalid',
          'Stored reviewed bytes do not match the recorded run digests',
        );
      resolved[kind] = row.bytes;
    }
    return {
      packet: resolved.packet,
      proposal: resolved.proposal,
      config: resolved.config,
      promptPolicy: resolved['prompt-policy'],
      schemaPolicy: resolved['schema-policy'],
      toolPolicy: resolved['tool-policy'],
    };
  }

  /** Issue exactly one signed attestation for a stored completed run. */
  issueAttestation(input: unknown): ReviewerServiceIssued {
    const value = assertExactObject(
      input,
      ISSUE_INPUT_KEYS,
      'issuance request',
    );
    assertIdentifier(value.runId, 'runId');
    const issuedAt = assertCanonicalTime(value.issuedAt, 'issuedAt');
    const expiresAt = assertCanonicalTime(value.expiresAt, 'expiresAt');
    const now = assertCanonicalTime(value.now, 'now');
    if (issuedAt > now)
      fail('rejected', 'Attestation issuance is in the future');
    if (expiresAt <= now) fail('rejected', 'Attestation would be expired');
    if (expiresAt <= issuedAt)
      fail('rejected', 'Attestation expiry must follow issuance');

    const records = this.snapshot();
    const run = records.runs.find(
      (candidate) => candidate.runId === value.runId,
    );
    if (!run) fail('rejected', 'Reviewer run record is missing');
    if (run.status !== 'completed')
      fail('rejected', 'Only a completed run can be attested');
    const completedAt = Date.parse(run.completedAt);
    if (completedAt > now) fail('rejected', 'Reviewer run is not complete');
    if (issuedAt < completedAt)
      fail('rejected', 'Attestation predates the authenticated run');

    const authorization = records.authorizations.find(
      (candidate) => candidate.authorizationId === run.authorizationId,
    );
    if (!authorization)
      fail('rejected', 'Reviewer authorization record is missing');
    if (authorization.revokedAt !== null)
      fail('rejected', 'Reviewer authorization is revoked');
    if (authorization.datasetRevision !== this.config.datasetRevision)
      fail('rejected', 'Authorization dataset scope mismatch');
    if (!authorization.taskKeys.includes(run.taskKey))
      fail('rejected', 'Authorization task scope mismatch');
    if (!sameIdentity(authorization.reviewer, run.reviewer))
      fail('rejected', 'Authorization reviewer identity mismatch');

    const policy = this.trustPolicy();
    const enrollment = findReviewerEnrollment(
      policy,
      run.reviewer.principal,
      run.reviewer.keyId,
    );
    if (!enrollment) fail('rejected', 'Reviewer key is not enrolled');
    if (enrollment.credentialId !== run.reviewer.credentialId)
      fail('rejected', 'Reviewer credential does not match the enrollment');
    if (reviewerEnrollmentState(enrollment, value.now as string) !== 'active')
      fail('rejected', 'Reviewer enrollment is not active');
    if (
      !reviewerScopeCovers(enrollment, this.config.datasetRevision, run.taskKey)
    )
      fail(
        'rejected',
        'Reviewer enrollment does not cover the dataset/task scope',
      );
    if (issuedAt < Date.parse(enrollment.notBefore))
      fail('rejected', 'Attestation predates reviewer enrollment validity');
    if (expiresAt > Date.parse(enrollment.notAfter))
      fail('rejected', 'Attestation exceeds reviewer enrollment validity');
    if (!enrollment.allowedModelIds.includes(run.modelId))
      fail('rejected', 'Reviewer model is not authorized');
    if (!enrollment.allowedConfigSha256.includes(run.configSha256))
      fail('rejected', 'Reviewer configuration is not authorized');

    const existing = this.db
      .query<{ attestation_id: string }, [string]>(
        'SELECT attestation_id FROM reviewer_attestations WHERE run_id = ?',
      )
      .get(run.runId);
    if (existing)
      fail('conflict', 'Attestation has already been issued for this run');

    const reviewed = this.storedInputs(run);
    const issued = issueReviewerAttestation(
      {
        principal: run.reviewer.principal,
        taskKey: run.taskKey,
        recordId: run.recordId,
        scopeFingerprint: run.scopeFingerprint,
        verdict: run.verdict,
        issuedAt: value.issuedAt as string,
        expiresAt: value.expiresAt as string,
        reviewed: {
          ...reviewed,
          evidenceIds: [...run.evidenceIds],
          modelId: run.modelId,
          providerId: run.providerId,
        },
      },
      {
        keyId: run.reviewer.keyId,
        privateKey: loadSigningKey(this.config.privateKeyFile),
        trustPolicy: policy,
        datasetRevision: this.config.datasetRevision,
        now: value.now as string,
      },
    );
    const envelopeText = canonicalJson(issued.envelope);
    const envelopeSha256 = sha256Hex(envelopeText);
    const transaction = this.db.transaction(() => {
      this.db.run(
        'INSERT INTO reviewer_attestations (attestation_id, run_id, envelope_json, envelope_digest) VALUES (?, ?, ?, ?)',
        [envelopeSha256, run.runId, envelopeText, envelopeSha256],
      );
    });
    try {
      transaction.immediate();
    } catch {
      fail('conflict', 'Attestation conflicts with an existing record');
    }
    return {
      runId: run.runId,
      envelope: issued.envelope,
      bindings: issued.bindings,
      envelopeSha256,
    };
  }

  /** Build the trusted Gate 2 snapshot from the service's own records. */
  snapshotRecords(): Gate2Records {
    return this.snapshot();
  }

  /** Write a canonical Gate 2 snapshot into the protected state directory. */
  exportGate2(outputPath: string): ReviewerServiceExport {
    if (!isAbsolute(outputPath))
      fail('config-insecure', 'export path must be absolute');
    const absolute = resolve(outputPath);
    if (dirname(absolute) !== resolve(this.config.stateDirectory))
      fail(
        'config-insecure',
        'export path must be a direct child of stateDirectory',
      );
    if (
      absolute === resolve(this.config.sqlitePath) ||
      absolute === resolve(this.config.configPath) ||
      absolute === resolve(this.config.privateKeyFile) ||
      absolute === resolve(this.config.trustPolicyFile)
    )
      fail(
        'config-insecure',
        'export path must not overwrite a protected input',
      );
    const existing = lstatSync(absolute, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile()))
      fail('config-insecure', 'export path must be a regular file');
    if (existing && existing.uid !== uid())
      fail('config-insecure', 'export path must be owned by the operator');

    const records = this.snapshot();
    const text = canonicalJson(records);
    const temporary = join(
      dirname(absolute),
      `.${basename(absolute)}.${process.pid}.tmp`,
    );
    let fd: number;
    try {
      fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
    } catch {
      fail('config-unreadable', 'export temporary file could not be created');
    }
    try {
      const bytes = Buffer.from(text, 'utf8');
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(fd, bytes, offset, bytes.length - offset);
      }
      fsyncSync(fd);
    } catch {
      closeSync(fd);
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort cleanup of our own temporary file.
      }
      fail('config-unreadable', 'export could not be written');
    }
    closeSync(fd);
    try {
      renameSync(temporary, absolute);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort cleanup of our own temporary file.
      }
      fail('config-unreadable', 'export could not be published');
    }
    return { path: absolute, sha256: sha256Hex(text), records };
  }
}

function inputKey(
  kind: ReviewedInputKind,
): keyof ReviewerServiceReviewedInputs {
  switch (kind) {
    case 'packet':
      return 'packet';
    case 'proposal':
      return 'proposal';
    case 'config':
      return 'config';
    case 'prompt-policy':
      return 'promptPolicy';
    case 'schema-policy':
      return 'schemaPolicy';
    case 'tool-policy':
      return 'toolPolicy';
  }
}

export function openReviewerService(configInput: unknown): ReviewerService {
  return ReviewerService.open(configInput);
}

function readCanonicalRecords(path: string): unknown {
  const text = decodeUtf8(
    readProtectedFile(path, 'Gate 2 records', MAX_RECORDS_BYTES, true),
    'Gate 2 records',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail('rejected', 'Gate 2 records must contain valid JSON');
  }
  if (text !== canonicalJson(parsed))
    fail('rejected', 'Gate 2 records must be stored as canonical JSON');
  return parsed;
}

/**
 * Verify an attestation end to end against an exported Gate 2 snapshot:
 * Gate 1 signature/binding verification plus Gate 2 authorization over the
 * snapshot's trusted service records.
 */
export function verifyReviewerServiceAttestation(
  input: unknown,
): ReviewerServiceVerification {
  const value = assertExactObject(
    input,
    VERIFY_INPUT_KEYS,
    'verification input',
  );
  const config = validateConfig(value.config);
  assertIdentifier(value.runId, 'runId');
  assertCanonicalTime(value.now, 'now');
  if (!isAbsolute(config.configPath))
    fail('config-insecure', 'config path must be absolute');

  let records: Gate2Records;
  try {
    records = validateGate2Records(value.records);
  } catch (error) {
    fail(
      'rejected',
      `Gate 2 records are invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const currentPolicy = loadTrustPolicyFile(config.trustPolicyFile);
  if (canonicalJson(records.trustPolicy) !== canonicalJson(currentPolicy))
    fail(
      'rejected',
      'Gate 2 records do not match the current trust policy; re-export them',
    );
  const service = records.services.find(
    (candidate) => candidate.serviceId === config.serviceId,
  );
  if (
    !service ||
    service.credentialId !== config.serviceCredentialId ||
    service.revokedAt !== null
  )
    fail(
      'rejected',
      'Gate 2 records do not contain this active service identity',
    );
  const run = records.runs.find((candidate) => candidate.runId === value.runId);
  if (!run) fail('rejected', 'Gate 2 run record is missing');
  if (run.serviceId !== config.serviceId)
    fail('rejected', 'Gate 2 run belongs to a different service');
  if (
    run.datasetRevision !== config.datasetRevision ||
    records.authorizations.every(
      (authorization) => authorization.authorizationId !== run.authorizationId,
    )
  )
    fail('rejected', 'Gate 2 run is not backed by this service dataset');

  let envelope: unknown = value.envelope;
  if (typeof envelope === 'string') {
    try {
      envelope = JSON.parse(envelope);
    } catch {
      fail('rejected', 'Attestation envelope must contain valid JSON');
    }
  }
  let signature: ReviewerSignatureCheck;
  try {
    signature = verifyReviewerAttestation(
      envelope,
      toReviewerVerifierPolicy(records.trustPolicy),
      {
        principal: run.reviewer.principal,
        taskKey: run.taskKey,
        recordId: run.recordId,
        scopeFingerprint: run.scopeFingerprint,
        packetSha256: run.packetSha256,
        proposalSha256: run.proposalSha256,
        evidenceIds: [...run.evidenceIds],
        modelId: run.modelId,
        configSha256: run.configSha256,
        promptPolicySha256: run.promptPolicySha256,
        schemaPolicySha256: run.schemaPolicySha256,
        toolPolicySha256: run.toolPolicySha256,
        providerId: run.providerId,
      },
      value.now as string,
    );
  } catch (error) {
    fail(
      'rejected',
      `Attestation did not verify: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const envelopeValue = envelope as { payload?: unknown };
  let payload: ReviewerAttestationPayload;
  try {
    payload = validateReviewerAttestationPayload(envelopeValue.payload);
  } catch (error) {
    fail(
      'rejected',
      `Attestation payload is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const gate2 = authorizeReviewerDecision(payload, records, {
    datasetRevision: config.datasetRevision,
    now: value.now as string,
  });
  if (
    gate2.status === 'authorized' &&
    gate2.reviewerPrincipal !== signature.principal
  )
    fail('rejected', 'Gate 2 reviewer identity does not match Gate 1');
  return {
    signature,
    payload,
    gate2,
    authorized: gate2.status === 'authorized',
  };
}

// ============================================================================
// Operator CLI
// ============================================================================

export const REVIEWER_SERVICE_USAGE = `Usage: bun scripts/insights/reviewer-service.ts <command> [options]

Commands:
  authorize     Record a reviewer authorization for this dataset/task scope.
  record-run    Record one authenticated run and its exact reviewed bytes.
  issue         Issue one signed attestation for a stored completed run.
  export-gate2  Write a canonical Gate 2 records snapshot.
  verify        Verify an attestation against an exported snapshot.

Every command requires --config <absolute-path>. There are no defaults.
Reviewed inputs must be absolute regular files. All times are canonical UTC.
The service performs no network or provider call and never logs key material.

authorize:
  --authorization-id <id> --reviewer-principal <p>
  --reviewer-credential-id <c> --reviewer-key-id <k>
  --task-key <key> (repeatable) --not-before <time> --not-after <time>
  --at <time>

record-run:
  --run-id <id> --invocation-id <id> --authorization-id <id>
  --status <completed|failed|cancelled>
  --reviewer-principal <p> --reviewer-credential-id <c> --reviewer-key-id <k>
  --author-principal <p> --author-credential-id <c>
  --task-key <key> --record-id <id> --scope-fingerprint <sha256>
  --evidence-id <id> (repeatable) --model-id <id> --provider-id <id>
  --verdict <accept|reject|defer>
  --started-at <time> --authenticated-at <time> --completed-at <time>
  --packet <path> --proposal <path> --model-config <path>
  --prompt-policy <path> --schema-policy <path> --tool-policy <path>
  --now <time>

issue:
  --run-id <id> --issued-at <time> --expires-at <time> --now <time>

export-gate2:
  --output <absolute-path-inside-state-directory>

verify:
  --records <path> --envelope <path> --run-id <id> --now <time>

Exit codes: 0 success/authorized, 1 policy rejection or deferred verification,
2 usage, configuration or store error.`;

type FlagValue = string | string[];

interface ParsedCommand {
  readonly command:
    'authorize' | 'record-run' | 'issue' | 'export-gate2' | 'verify';
  readonly values: Map<string, FlagValue>;
}

const COMMAND_FLAGS: Record<
  ParsedCommand['command'],
  { required: readonly string[]; repeatable: readonly string[] }
> = {
  authorize: {
    required: [
      'config',
      'authorization-id',
      'reviewer-principal',
      'reviewer-credential-id',
      'reviewer-key-id',
      'task-key',
      'not-before',
      'not-after',
      'at',
    ],
    repeatable: ['task-key'],
  },
  'record-run': {
    required: [
      'config',
      'run-id',
      'invocation-id',
      'authorization-id',
      'status',
      'reviewer-principal',
      'reviewer-credential-id',
      'reviewer-key-id',
      'author-principal',
      'author-credential-id',
      'task-key',
      'record-id',
      'scope-fingerprint',
      'evidence-id',
      'model-id',
      'provider-id',
      'verdict',
      'started-at',
      'authenticated-at',
      'completed-at',
      'packet',
      'proposal',
      'model-config',
      'prompt-policy',
      'schema-policy',
      'tool-policy',
      'now',
    ],
    repeatable: ['evidence-id'],
  },
  issue: {
    required: ['config', 'run-id', 'issued-at', 'expires-at', 'now'],
    repeatable: [],
  },
  'export-gate2': {
    required: ['config', 'output'],
    repeatable: [],
  },
  verify: {
    required: ['config', 'records', 'envelope', 'run-id', 'now'],
    repeatable: [],
  },
};

function parseArguments(argv: readonly string[]): ParsedCommand | null {
  const [command, ...rest] = argv;
  if (
    command !== 'authorize' &&
    command !== 'record-run' &&
    command !== 'issue' &&
    command !== 'export-gate2' &&
    command !== 'verify'
  )
    return null;
  const spec = COMMAND_FLAGS[command];
  const values = new Map<string, FlagValue>();
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]!;
    if (!argument.startsWith('--')) return null;
    const name = argument.slice(2);
    if (!spec.required.includes(name)) return null;
    const next = rest[index + 1];
    if (next === undefined || next.startsWith('--')) return null;
    const repeatable = spec.repeatable.includes(name);
    const current = values.get(name);
    if (current === undefined) {
      values.set(name, repeatable ? [next] : next);
    } else if (repeatable) {
      (current as string[]).push(next);
    } else {
      return null;
    }
    index += 1;
  }
  if (spec.required.some((name) => !values.has(name))) return null;
  for (const value of values.values()) {
    if (Array.isArray(value) && value.length === 0) return null;
    if (typeof value === 'string' && value.length === 0) return null;
  }
  return { command, values };
}

function flag(arguments_: ParsedCommand, name: string): string {
  const value = arguments_.values.get(name);
  if (typeof value !== 'string') fail('usage', `Missing --${name}`);
  return value;
}

function listFlag(arguments_: ParsedCommand, name: string): string[] {
  const value = arguments_.values.get(name);
  if (!Array.isArray(value) || value.length === 0)
    fail('usage', `Missing --${name}`);
  return value;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function readReviewedFile(path: string, label: string): Uint8Array {
  if (!isAbsolute(path)) fail('usage', `${label} path must be absolute`);
  return readProtectedFile(path, label, MAX_REVIEWED_BYTES, false);
}

function readEnvelope(path: string): unknown {
  const text = decodeUtf8(
    readProtectedFile(path, 'attestation envelope', MAX_ENVELOPE_BYTES, false),
    'attestation envelope',
  );
  try {
    return JSON.parse(text);
  } catch {
    fail('rejected', 'Attestation envelope must contain valid JSON');
  }
}

export interface ReviewerServiceCliDependencies {
  readonly stdout?: (message: string) => void;
  readonly stderr?: (message: string) => void;
}

/**
 * Execute one CLI invocation and return its exit code. The command is
 * deterministic: every clock, path and identity is supplied by the operator.
 */
export function runReviewerServiceCli(
  argv: readonly string[],
  dependencies: ReviewerServiceCliDependencies = {},
): number {
  const stdout = dependencies.stdout ?? ((message) => console.log(message));
  const stderr = dependencies.stderr ?? ((message) => console.error(message));
  if (
    argv.length === 1 &&
    (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help')
  ) {
    stdout(REVIEWER_SERVICE_USAGE);
    return 0;
  }
  const parsed = parseArguments(argv);
  if (!parsed) {
    stderr(REVIEWER_SERVICE_USAGE);
    return 2;
  }

  let service: ReviewerService | null = null;
  try {
    const config = loadReviewerServiceConfig(flag(parsed, 'config'));
    switch (parsed.command) {
      case 'authorize': {
        service = ReviewerService.open(config);
        const record = service.authorizeReviewer({
          authorizationId: flag(parsed, 'authorization-id'),
          reviewer: {
            principal: flag(parsed, 'reviewer-principal'),
            credentialId: flag(parsed, 'reviewer-credential-id'),
            keyId: flag(parsed, 'reviewer-key-id'),
          },
          taskKeys: listFlag(parsed, 'task-key').sort(compareUtf8),
          notBefore: flag(parsed, 'not-before'),
          notAfter: flag(parsed, 'not-after'),
          at: flag(parsed, 'at'),
        });
        stdout(
          JSON.stringify({
            status: 'authorized',
            authorizationId: record.authorizationId,
            reviewerPrincipal: record.reviewer.principal,
            taskKeys: record.taskKeys,
          }),
        );
        return 0;
      }
      case 'record-run': {
        const status = flag(parsed, 'status');
        if (
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'cancelled'
        )
          fail('usage', 'Invalid --status');
        const verdict = flag(parsed, 'verdict');
        if (verdict !== 'accept' && verdict !== 'reject' && verdict !== 'defer')
          fail('usage', 'Invalid --verdict');
        service = ReviewerService.open(config);
        const record = service.recordRun({
          runId: flag(parsed, 'run-id'),
          invocationId: flag(parsed, 'invocation-id'),
          authorizationId: flag(parsed, 'authorization-id'),
          status,
          reviewer: {
            principal: flag(parsed, 'reviewer-principal'),
            credentialId: flag(parsed, 'reviewer-credential-id'),
            keyId: flag(parsed, 'reviewer-key-id'),
          },
          author: {
            principal: flag(parsed, 'author-principal'),
            credentialId: flag(parsed, 'author-credential-id'),
          },
          taskKey: flag(parsed, 'task-key'),
          recordId: flag(parsed, 'record-id'),
          scopeFingerprint: flag(parsed, 'scope-fingerprint'),
          evidenceIds: listFlag(parsed, 'evidence-id').sort(compareUtf8),
          modelId: flag(parsed, 'model-id'),
          providerId: flag(parsed, 'provider-id'),
          verdict,
          startedAt: flag(parsed, 'started-at'),
          authenticatedAt: flag(parsed, 'authenticated-at'),
          completedAt: flag(parsed, 'completed-at'),
          now: flag(parsed, 'now'),
          reviewed: {
            packet: readReviewedFile(flag(parsed, 'packet'), 'reviewed packet'),
            proposal: readReviewedFile(
              flag(parsed, 'proposal'),
              'reviewed proposal',
            ),
            config: readReviewedFile(
              flag(parsed, 'model-config'),
              'reviewed config',
            ),
            promptPolicy: readReviewedFile(
              flag(parsed, 'prompt-policy'),
              'reviewed prompt policy',
            ),
            schemaPolicy: readReviewedFile(
              flag(parsed, 'schema-policy'),
              'reviewed schema policy',
            ),
            toolPolicy: readReviewedFile(
              flag(parsed, 'tool-policy'),
              'reviewed tool policy',
            ),
          },
        });
        stdout(
          JSON.stringify({
            status: 'recorded',
            runId: record.runId,
            invocationId: record.invocationId,
            packetSha256: record.packetSha256,
            proposalSha256: record.proposalSha256,
            verdict: record.verdict,
          }),
        );
        return 0;
      }
      case 'issue': {
        service = ReviewerService.open(config);
        const issued = service.issueAttestation({
          runId: flag(parsed, 'run-id'),
          issuedAt: flag(parsed, 'issued-at'),
          expiresAt: flag(parsed, 'expires-at'),
          now: flag(parsed, 'now'),
        });
        stdout(
          JSON.stringify({
            status: 'issued',
            runId: issued.runId,
            envelopeSha256: issued.envelopeSha256,
            envelope: issued.envelope,
          }),
        );
        return 0;
      }
      case 'export-gate2': {
        service = ReviewerService.open(config);
        const exported = service.exportGate2(flag(parsed, 'output'));
        stdout(
          JSON.stringify({
            status: 'exported',
            path: exported.path,
            sha256: exported.sha256,
          }),
        );
        return 0;
      }
      case 'verify': {
        const records = readCanonicalRecords(flag(parsed, 'records'));
        const envelope = readEnvelope(flag(parsed, 'envelope'));
        const verification = verifyReviewerServiceAttestation({
          config,
          runId: flag(parsed, 'run-id'),
          envelope,
          records,
          now: flag(parsed, 'now'),
        });
        stdout(
          JSON.stringify({
            status: verification.authorized ? 'authorized' : 'deferred',
            signature: verification.signature,
            gate2: verification.gate2,
          }),
        );
        return verification.authorized ? 0 : 1;
      }
    }
  } catch (error) {
    if (error instanceof ReviewerServiceError) {
      stderr(error.message);
      return error.code === 'usage' ||
        error.code === 'config-invalid' ||
        error.code === 'config-unreadable' ||
        error.code === 'config-insecure' ||
        error.code === 'store-invalid'
        ? 2
        : 1;
    }
    stderr('reviewer service operation failed');
    return 2;
  } finally {
    service?.close();
  }
}

if (import.meta.main) {
  process.exitCode = runReviewerServiceCli(process.argv.slice(2));
}
