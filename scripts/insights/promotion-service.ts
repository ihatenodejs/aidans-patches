// Runnable promotion control-plane service (plans 07, 12 and 17).
//
// This module is the composition root for the promotion gate. It loads a
// private JSON configuration, constructs the real GitHub transport, durable
// store, gate app and push-detection scheduler, and serves exactly one
// webhook route plus a health check. It never merges, approves, releases or
// deploys, and it never invokes a review provider: detection merely schedules
// a reconciliation of the already-ingested, out-of-band report.
//
// Secrets are read from operator-custodied files (or the documented
// environment variables) and are never included in configuration errors,
// HTTP responses or CLI output.

import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  GitHubPromotionClient,
  WebhookVerificationError,
  type GitHubCheckRun,
  type GitHubFetch,
} from './promotion-github';
import {
  PromotionApp,
  type PromotionCurrentStateResolver,
  type PromotionGateResult,
  type PromotionPrerequisite,
  type PromotionPrerequisiteResolver,
  type PromotionPublicationWriter,
  type PromotionWebhookRequest,
  type PromotionWebhookResult,
} from './promotion-app';
import {
  PromotionDetectionError,
  createPromotionDetectionScheduler,
  type PromotionDetectionOutcome,
  type PromotionDetectionTarget,
  type PromotionPushRequest,
} from './promotion-detection';
import {
  createPromotionStore,
  type PromotionReportRecord,
  type PromotionSignerEnrollment,
  type PromotionStore,
} from '../../tools/insights-review/src/promotion-store';
import {
  assertPromotionReportMatchesDerivedInputs,
  createPromotionValidatorAdapter,
  derivePromotionCandidateInputs,
  derivePromotionCurrentState,
  type DerivedPromotionCandidateInputs,
  type PromotionCurrentStateDerivationInput,
  type PromotionInputDerivationOptions,
  type SynchronousPromotionValidatorAdapter,
} from './promotion-inputs';
import type {
  PromotionInputKind,
  PromotionIntendedUse,
  PromotionReviewProvider,
} from '../../tools/insights-review/src/promotion-report';

// ============================================================================
// Fixed deployment identity
// ============================================================================

export const PROMOTION_SERVICE_CANDIDATE_BRANCH = 'dev';
export const PROMOTION_SERVICE_BASE_BRANCH = 'main';
export const PROMOTION_SERVICE_CHANNEL = 'stable';
export const PROMOTION_SERVICE_MAX_BODY_BYTES = 1024 * 1024;
export const PROMOTION_APP_PRIVATE_KEY_ENV = 'PROMOTION_APP_PRIVATE_KEY';
export const PROMOTION_WEBHOOK_SECRET_ENV = 'PROMOTION_WEBHOOK_SECRET';
export const PROMOTION_SERVICE_USAGE = `Usage: bun scripts/insights/promotion-service.ts <command> --config <path>

Commands:
  serve       Load the configuration, start the webhook endpoint and run until
              SIGINT/SIGTERM, then stop the server and close the store.
  revalidate  Recompute the gate for the current candidate/base and exit.
              Exit 0 when the gate succeeds, 1 when it fails closed.

Options:
  --config <path>  Private JSON configuration file (required).
  --help           Show this help.

Exit codes: 0 success, 1 gate failure (revalidate), 2 usage/config/startup
error. The service never merges, releases, deploys or runs inference; the
production OMP provider remains blocked.

Deployment requirement: run exactly one service instance against the SQLite
store and drain the previous instance before starting another. Publication is
serialized inside this process only; there is no cross-process fencing.`;

const REPOSITORY_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const HOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PEM_PUBLIC_KEY = /-----BEGIN PUBLIC KEY-----/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_ENROLLMENT_BYTES = 256 * 1024;
const MAX_REPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// ============================================================================
// Configuration
// ============================================================================

export type PromotionServiceConfigErrorCode =
  | 'config-unreadable'
  | 'config-invalid'
  | 'config-insecure-mode'
  | 'config-missing-secret';

/** Configuration failure with a safe message (never contains secret values). */
export class PromotionServiceConfigError extends Error {
  readonly code: PromotionServiceConfigErrorCode;

  constructor(code: PromotionServiceConfigErrorCode, message: string) {
    super(message);
    this.name = 'PromotionServiceConfigError';
    this.code = code;
  }
}

/** Exact JSON shape accepted from the operator-supplied configuration file. */
export interface PromotionServiceFileConfig {
  readonly repository: string;
  readonly appId: number;
  readonly installationId: number;
  readonly privateKeyPath?: string;
  readonly webhookSecretPath?: string;
  /** Environment variable name holding the webhook secret. */
  readonly webhookSecretEnv?: string;
  readonly trustedBotUserId: number;
  readonly sqlitePath: string;
  readonly holderId: string;
  readonly leaseHolderId: string;
  /** Producer report validity bound, applied by out-of-band report creation. */
  readonly reportTtlMs: number;
  readonly port: number;
  readonly candidateBranch?: string;
  readonly baseBranch?: string;
  readonly channel?: string;
  readonly producerSignerPath: string;
  readonly enrollmentPath: string;
  /** Trusted offline current-state derivation inputs (local Git checkout). */
  readonly derivation: PromotionServiceDerivationConfig;
  /** Fixed approval use; only `real-approval` is accepted. */
  readonly intendedUse?: PromotionIntendedUse;
  /** SHA-256 of the exact trusted OMP production provider identity bytes. */
  readonly reviewProviderIdentityDigest: string;
  /** Explicit acknowledgement that exactly one service instance may run. */
  readonly deploymentMode: 'single-instance';
}

export interface PromotionServiceDerivationConfig {
  /** Checkout root used for read-only Git derivation and trusted tool bytes. */
  readonly repositoryRoot: string;
  readonly datasetPath?: string;
  readonly metadataPath: string;
  readonly bundlePath: string;
  readonly targetBindingPath: string;
  readonly bundleVersion: string;
  readonly promptPath: string;
  readonly schemaPath: string;
  readonly modelConfigPath: string;
  readonly policyPath: string;
  readonly sourceRequiredPaths: readonly string[];
  readonly sourceSharedDirectories: readonly string[];
  readonly validatorSourcePaths: readonly string[];
  readonly validatorVersion?: string;
  readonly validatorDigest?: string;
}

/** Fully resolved runtime configuration. Contains secrets; never serialize. */
export interface PromotionServiceConfig {
  readonly repository: string;
  readonly appId: number;
  readonly installationId: number;
  readonly privateKeyPem: string;
  readonly webhookSecret: string;
  readonly trustedBotUserId: number;
  readonly sqlitePath: string;
  readonly holderId: string;
  readonly leaseHolderId: string;
  readonly reportTtlMs: number;
  readonly port: number;
  readonly candidateBranch: typeof PROMOTION_SERVICE_CANDIDATE_BRANCH;
  readonly baseBranch: typeof PROMOTION_SERVICE_BASE_BRANCH;
  readonly channel: typeof PROMOTION_SERVICE_CHANNEL;
  readonly producerSignerPath: string | null;
  readonly enrollmentPath: string;
  readonly enrollment: PromotionSignerEnrollment;
  readonly derivation: PromotionServiceDerivationConfig;
  readonly intendedUse: 'real-approval';
  readonly reviewProvider: PromotionReviewProvider;
  readonly deploymentMode: 'single-instance';
}

export interface PromotionServiceFsStat {
  isFile(): boolean;
  isDirectory?(): boolean;
  readonly mode: number;
  readonly size: number;
}

export interface LoadPromotionServiceConfigOptions {
  readonly env?: Record<string, string | undefined>;
  readonly readFile?: (path: string) => string;
  readonly stat?: (path: string) => PromotionServiceFsStat;
}

const FILE_CONFIG_KEYS: readonly string[] = [
  'repository',
  'appId',
  'installationId',
  'privateKeyPath',
  'webhookSecretPath',
  'webhookSecretEnv',
  'trustedBotUserId',
  'sqlitePath',
  'holderId',
  'leaseHolderId',
  'reportTtlMs',
  'port',
  'candidateBranch',
  'baseBranch',
  'channel',
  'producerSignerPath',
  'enrollmentPath',
  'derivation',
  'intendedUse',
  'reviewProviderIdentityDigest',
  'deploymentMode',
];

const DERIVATION_CONFIG_KEYS: readonly string[] = [
  'repositoryRoot',
  'datasetPath',
  'metadataPath',
  'bundlePath',
  'targetBindingPath',
  'bundleVersion',
  'promptPath',
  'schemaPath',
  'modelConfigPath',
  'policyPath',
  'sourceRequiredPaths',
  'sourceSharedDirectories',
  'validatorSourcePaths',
  'validatorVersion',
  'validatorDigest',
];

function invalid(message: string): PromotionServiceConfigError {
  return new PromotionServiceConfigError('config-invalid', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function requirePositiveInteger(
  value: unknown,
  label: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximum
  )
    throw invalid(`${label} must be a positive integer`);
  return value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw invalid(`${label} must be a non-empty string`);
  return value;
}

function requirePrivateFile(
  path: unknown,
  label: string,
  stat: (path: string) => PromotionServiceFsStat,
): string {
  const resolved = requireNonEmptyString(path, label);
  let info: PromotionServiceFsStat;
  try {
    info = stat(resolved);
  } catch {
    throw new PromotionServiceConfigError(
      'config-unreadable',
      `${label} is not readable`,
    );
  }
  if (!info.isFile()) throw invalid(`${label} must be a regular file`);
  if ((info.mode & 0o077) !== 0)
    throw new PromotionServiceConfigError(
      'config-insecure-mode',
      `${label} must not be accessible by group or others (chmod 600)`,
    );
  return resolved;
}

function readBoundedFile(
  path: string,
  label: string,
  maxBytes: number,
  readFile: (path: string) => string,
): string {
  let content: string;
  try {
    content = readFile(path);
  } catch {
    throw new PromotionServiceConfigError(
      'config-unreadable',
      `${label} is not readable`,
    );
  }
  if (content.length > maxBytes)
    throw invalid(`${label} exceeds the maximum supported size`);
  return content;
}

/** Strip only line terminators; a secret may contain meaningful spaces. */
function trimSecret(value: string): string {
  return value.replace(/[\r\n]+$/u, '');
}

function requireStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw invalid(`${label} must be a non-empty array`);
  const entries = value.map((entry, index) =>
    requireNonEmptyString(entry, `${label}[${index}]`),
  );
  if (new Set(entries).size !== entries.length)
    throw invalid(`${label} contains duplicates`);
  return entries;
}

function parseDerivationConfig(
  value: unknown,
  stat: (path: string) => PromotionServiceFsStat,
): PromotionServiceDerivationConfig {
  if (!isPlainObject(value)) throw invalid('derivation must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!DERIVATION_CONFIG_KEYS.includes(key))
      throw invalid(`Unknown derivation field: ${key}`);
  }
  const repositoryRoot = requireNonEmptyString(
    value.repositoryRoot,
    'derivation.repositoryRoot',
  );
  let rootStat: PromotionServiceFsStat;
  try {
    rootStat = stat(repositoryRoot);
  } catch {
    throw new PromotionServiceConfigError(
      'config-unreadable',
      'derivation.repositoryRoot is not readable',
    );
  }
  if (rootStat.isDirectory?.() === false)
    throw invalid('derivation.repositoryRoot must be a directory');
  const datasetPath =
    value.datasetPath === undefined
      ? undefined
      : requireNonEmptyString(value.datasetPath, 'derivation.datasetPath');
  const validatorDigest =
    value.validatorDigest === undefined
      ? undefined
      : requireNonEmptyString(
          value.validatorDigest,
          'derivation.validatorDigest',
        );
  if (validatorDigest !== undefined && !SHA256_PATTERN.test(validatorDigest))
    throw invalid('derivation.validatorDigest must be a lowercase SHA-256');
  const validatorVersion =
    value.validatorVersion === undefined
      ? undefined
      : requireNonEmptyString(
          value.validatorVersion,
          'derivation.validatorVersion',
        );
  return {
    repositoryRoot,
    ...(datasetPath === undefined ? {} : { datasetPath }),
    metadataPath: requireNonEmptyString(
      value.metadataPath,
      'derivation.metadataPath',
    ),
    bundlePath: requireNonEmptyString(
      value.bundlePath,
      'derivation.bundlePath',
    ),
    targetBindingPath: requireNonEmptyString(
      value.targetBindingPath,
      'derivation.targetBindingPath',
    ),
    bundleVersion: requireNonEmptyString(
      value.bundleVersion,
      'derivation.bundleVersion',
    ),
    promptPath: requireNonEmptyString(
      value.promptPath,
      'derivation.promptPath',
    ),
    schemaPath: requireNonEmptyString(
      value.schemaPath,
      'derivation.schemaPath',
    ),
    modelConfigPath: requireNonEmptyString(
      value.modelConfigPath,
      'derivation.modelConfigPath',
    ),
    policyPath: requireNonEmptyString(
      value.policyPath,
      'derivation.policyPath',
    ),
    sourceRequiredPaths: requireStringArray(
      value.sourceRequiredPaths,
      'derivation.sourceRequiredPaths',
    ),
    sourceSharedDirectories: requireStringArray(
      value.sourceSharedDirectories,
      'derivation.sourceSharedDirectories',
    ),
    validatorSourcePaths: requireStringArray(
      value.validatorSourcePaths,
      'derivation.validatorSourcePaths',
    ),
    ...(validatorVersion === undefined ? {} : { validatorVersion }),
    ...(validatorDigest === undefined ? {} : { validatorDigest }),
  };
}

function readSecretFile(
  path: string,
  label: string,
  readFile: (path: string) => string,
): string {
  const secret = trimSecret(
    readBoundedFile(path, label, MAX_CONFIG_BYTES, readFile),
  );
  if (secret.length === 0) throw invalid(`${label} is empty`);
  return secret;
}

function validateEnrollment(
  value: unknown,
  label: string,
): PromotionSignerEnrollment {
  if (!isPlainObject(value)) throw invalid(`${label} must be a JSON object`);
  const signers = value.signers;
  if (!Array.isArray(signers) || signers.length === 0 || signers.length > 64)
    throw invalid(`${label}.signers must contain 1-64 keys`);
  const seenSignerIds = new Set<string>();
  const seenPublicKeys = new Set<string>();
  const parsedSigners = signers.map((signer, index) => {
    if (!isPlainObject(signer))
      throw invalid(`${label}.signers[${index}] must be an object`);
    const signerId = requireNonEmptyString(
      signer.signerId,
      `${label}.signers[${index}].signerId`,
    );
    if (signerId.length > 128)
      throw invalid(`${label}.signers[${index}].signerId is too long`);
    if (seenSignerIds.has(signerId))
      throw invalid(`${label} contains a duplicate signer ID`);
    seenSignerIds.add(signerId);
    const publicKeyPem = requireNonEmptyString(
      signer.publicKeyPem,
      `${label}.signers[${index}].publicKeyPem`,
    );
    if (!PEM_PUBLIC_KEY.test(publicKeyPem))
      throw invalid(
        `${label}.signers[${index}].publicKeyPem is not an SPKI public key`,
      );
    if (seenPublicKeys.has(publicKeyPem))
      throw invalid(`${label} contains a duplicate public key`);
    seenPublicKeys.add(publicKeyPem);
    const targets = signer.targets;
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > 16)
      throw invalid(
        `${label}.signers[${index}].targets must contain 1-16 targets`,
      );
    const parsedTargets = targets.map((target, targetIndex) => {
      if (!isPlainObject(target))
        throw invalid(
          `${label}.signers[${index}].targets[${targetIndex}] must be an object`,
        );
      const repository = requireNonEmptyString(
        target.repository,
        `${label}.signers[${index}].targets[${targetIndex}].repository`,
      );
      if (!REPOSITORY_PATTERN.test(repository))
        throw invalid(
          `${label}.signers[${index}].targets[${targetIndex}].repository must be owner/name`,
        );
      return {
        repository,
        candidateBranch: requireNonEmptyString(
          target.candidateBranch,
          `${label}.signers[${index}].targets[${targetIndex}].candidateBranch`,
        ),
        baseBranch: requireNonEmptyString(
          target.baseBranch,
          `${label}.signers[${index}].targets[${targetIndex}].baseBranch`,
        ),
        channel: requireNonEmptyString(
          target.channel,
          `${label}.signers[${index}].targets[${targetIndex}].channel`,
        ),
      };
    });
    return { signerId, publicKeyPem, targets: parsedTargets };
  });

  const revokedSignerIds = value.revokedSignerIds;
  if (!Array.isArray(revokedSignerIds))
    throw invalid(`${label}.revokedSignerIds must be an array`);
  const revokedIds = revokedSignerIds.map((entry, index) => {
    const id = requireNonEmptyString(
      entry,
      `${label}.revokedSignerIds[${index}]`,
    );
    if (id.length > 128)
      throw invalid(`${label}.revokedSignerIds[${index}] is too long`);
    return id;
  });

  let revokedKeys: string[] | undefined;
  if (value.revokedPublicKeySha256 !== undefined) {
    if (!Array.isArray(value.revokedPublicKeySha256))
      throw invalid(`${label}.revokedPublicKeySha256 must be an array`);
    revokedKeys = value.revokedPublicKeySha256.map((entry, index) => {
      if (typeof entry !== 'string' || !SHA256_PATTERN.test(entry))
        throw invalid(
          `${label}.revokedPublicKeySha256[${index}] must be a lowercase SHA-256`,
        );
      return entry;
    });
  }

  return {
    signers: parsedSigners,
    revokedSignerIds: revokedIds,
    ...(revokedKeys === undefined
      ? {}
      : { revokedPublicKeySha256: revokedKeys }),
  };
}

/**
 * Load and strictly validate a private JSON configuration file.
 *
 * Unknown keys, unsafe secret-file modes, ambient secret override conflicts,
 * fixed-identity mismatches and invalid ranges fail closed. Error messages
 * name only the offending field or path, never a secret value.
 */
export function loadPromotionServiceConfig(
  configPath: string,
  options: LoadPromotionServiceConfigOptions = {},
): PromotionServiceConfig {
  const env = options.env ?? process.env;
  const readFile =
    options.readFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const stat =
    options.stat ??
    ((path: string) => {
      const info = statSync(path);
      return {
        isFile: () => info.isFile(),
        isDirectory: () => info.isDirectory(),
        mode: info.mode,
        size: info.size,
      };
    });

  if (typeof configPath !== 'string' || configPath.trim().length === 0)
    throw invalid('Configuration path must be a non-empty string');

  // The config file itself carries paths only, but it is still read as bytes.
  let configStat: PromotionServiceFsStat;
  try {
    configStat = stat(configPath);
  } catch {
    throw new PromotionServiceConfigError(
      'config-unreadable',
      'Configuration file is not readable',
    );
  }
  if (!configStat.isFile())
    throw invalid('Configuration path must be a regular file');
  if (configStat.size > MAX_CONFIG_BYTES)
    throw invalid('Configuration file exceeds the maximum supported size');
  const text = readBoundedFile(
    configPath,
    'Configuration file',
    MAX_CONFIG_BYTES,
    readFile,
  );

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid('Configuration file is not valid JSON');
  }
  if (!isPlainObject(raw)) throw invalid('Configuration must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!FILE_CONFIG_KEYS.includes(key))
      throw invalid(`Unknown configuration field: ${key}`);
  }

  const repository = requireNonEmptyString(raw.repository, 'repository');
  if (!REPOSITORY_PATTERN.test(repository))
    throw invalid('repository must be exactly owner/name');
  const appId = requirePositiveInteger(raw.appId, 'appId');
  const installationId = requirePositiveInteger(
    raw.installationId,
    'installationId',
  );
  const trustedBotUserId = requirePositiveInteger(
    raw.trustedBotUserId,
    'trustedBotUserId',
  );
  const sqlitePath = requireNonEmptyString(raw.sqlitePath, 'sqlitePath');
  if (sqlitePath !== ':memory:') {
    let directory: PromotionServiceFsStat;
    try {
      directory = stat(dirname(sqlitePath));
    } catch {
      throw new PromotionServiceConfigError(
        'config-unreadable',
        'sqlitePath parent directory is not readable',
      );
    }
    if (
      directory.isDirectory?.() === false ||
      (directory.mode & 0o500) !== 0o500
    ) {
      throw new PromotionServiceConfigError(
        'config-unreadable',
        'sqlitePath parent directory is not accessible',
      );
    }
  }
  const holderId = requireNonEmptyString(raw.holderId, 'holderId');
  if (!HOLDER_PATTERN.test(holderId))
    throw invalid('holderId must be a stable lease holder identity');
  const leaseHolderId = requireNonEmptyString(
    raw.leaseHolderId,
    'leaseHolderId',
  );
  if (!HOLDER_PATTERN.test(leaseHolderId))
    throw invalid('leaseHolderId must be a stable lease holder identity');
  const reportTtlMs = requirePositiveInteger(
    raw.reportTtlMs,
    'reportTtlMs',
    MAX_REPORT_TTL_MS,
  );
  const port = requirePositiveInteger(raw.port, 'port', 65535);

  const candidateBranch =
    raw.candidateBranch ?? PROMOTION_SERVICE_CANDIDATE_BRANCH;
  if (candidateBranch !== PROMOTION_SERVICE_CANDIDATE_BRANCH)
    throw invalid(
      `candidateBranch must be ${PROMOTION_SERVICE_CANDIDATE_BRANCH}`,
    );
  const baseBranch = raw.baseBranch ?? PROMOTION_SERVICE_BASE_BRANCH;
  if (baseBranch !== PROMOTION_SERVICE_BASE_BRANCH)
    throw invalid(`baseBranch must be ${PROMOTION_SERVICE_BASE_BRANCH}`);
  const channel = raw.channel ?? PROMOTION_SERVICE_CHANNEL;
  if (channel !== PROMOTION_SERVICE_CHANNEL)
    throw invalid(`channel must be ${PROMOTION_SERVICE_CHANNEL}`);

  const privateKeyPath = raw.privateKeyPath;
  const privateKeyEnv = env[PROMOTION_APP_PRIVATE_KEY_ENV];
  if (privateKeyPath !== undefined && privateKeyEnv !== undefined)
    throw invalid(
      `Set only one of privateKeyPath or ${PROMOTION_APP_PRIVATE_KEY_ENV}`,
    );
  let privateKeyPem: string;
  if (privateKeyPath !== undefined) {
    const path = requirePrivateFile(privateKeyPath, 'privateKeyPath', stat);
    privateKeyPem = readSecretFile(path, 'privateKeyPath', readFile);
  } else if (privateKeyEnv !== undefined) {
    privateKeyPem = trimSecret(privateKeyEnv);
    if (privateKeyPem.length === 0)
      throw new PromotionServiceConfigError(
        'config-missing-secret',
        `${PROMOTION_APP_PRIVATE_KEY_ENV} is empty`,
      );
  } else {
    throw new PromotionServiceConfigError(
      'config-missing-secret',
      `Set privateKeyPath or ${PROMOTION_APP_PRIVATE_KEY_ENV}`,
    );
  }

  const webhookSecretPath = raw.webhookSecretPath;
  const webhookSecretEnvName =
    raw.webhookSecretEnv === undefined
      ? PROMOTION_WEBHOOK_SECRET_ENV
      : requireNonEmptyString(raw.webhookSecretEnv, 'webhookSecretEnv');
  if (!ENV_NAME_PATTERN.test(webhookSecretEnvName))
    throw invalid('webhookSecretEnv must be a valid environment variable name');
  if (webhookSecretPath !== undefined && raw.webhookSecretEnv !== undefined)
    throw invalid('Set only one of webhookSecretPath or webhookSecretEnv');
  let webhookSecret: string;
  if (webhookSecretPath !== undefined) {
    const path = requirePrivateFile(
      webhookSecretPath,
      'webhookSecretPath',
      stat,
    );
    webhookSecret = readSecretFile(path, 'webhookSecretPath', readFile);
  } else {
    const value = env[webhookSecretEnvName];
    if (value === undefined)
      throw new PromotionServiceConfigError(
        'config-missing-secret',
        `Webhook secret environment variable ${webhookSecretEnvName} is not set`,
      );
    webhookSecret = trimSecret(value);
    if (webhookSecret.length === 0)
      throw new PromotionServiceConfigError(
        'config-missing-secret',
        `Webhook secret environment variable ${webhookSecretEnvName} is empty`,
      );
  }

  const enrollmentPath = requirePrivateFile(
    raw.enrollmentPath,
    'enrollmentPath',
    stat,
  );
  const enrollmentText = readBoundedFile(
    enrollmentPath,
    'enrollmentPath',
    MAX_ENROLLMENT_BYTES,
    readFile,
  );
  let enrollmentRaw: unknown;
  try {
    enrollmentRaw = JSON.parse(enrollmentText);
  } catch {
    throw invalid('enrollmentPath is not valid JSON');
  }
  const enrollment = validateEnrollment(enrollmentRaw, 'enrollment');

  const producerSignerPath = requirePrivateFile(
    raw.producerSignerPath,
    'producerSignerPath',
    stat,
  );

  const derivation = parseDerivationConfig(raw.derivation, stat);

  const intendedUse = raw.intendedUse ?? 'real-approval';
  if (intendedUse !== 'real-approval')
    throw invalid('intendedUse must be real-approval');
  const reviewProviderIdentityDigest = raw.reviewProviderIdentityDigest;
  if (
    typeof reviewProviderIdentityDigest !== 'string' ||
    !SHA256_PATTERN.test(reviewProviderIdentityDigest)
  )
    throw invalid('reviewProviderIdentityDigest must be a lowercase SHA-256');
  if (raw.deploymentMode !== 'single-instance')
    throw invalid(
      'deploymentMode must be single-instance; this service has no cross-process fencing',
    );

  return {
    repository,
    appId,
    installationId,
    privateKeyPem,
    webhookSecret,
    trustedBotUserId,
    sqlitePath,
    holderId,
    leaseHolderId,
    reportTtlMs,
    port,
    candidateBranch: PROMOTION_SERVICE_CANDIDATE_BRANCH,
    baseBranch: PROMOTION_SERVICE_BASE_BRANCH,
    channel: PROMOTION_SERVICE_CHANNEL,
    producerSignerPath,
    enrollmentPath,
    enrollment,
    derivation,
    intendedUse: 'real-approval',
    reviewProvider: {
      kind: 'omp',
      production: true,
      identityDigest: reviewProviderIdentityDigest,
    },
    deploymentMode: 'single-instance',
  };
}

// ============================================================================
// Trusted current-state, checks and publication wiring
// ============================================================================

export const PROMOTION_REQUIRED_CHECK_NAME = 'Test & Build Gate';
export const PROMOTION_VERIFICATION_CHECK_NAME = 'Insights Verification';
export const PROMOTION_SINGLE_INSTANCE_REQUIREMENT =
  'Deployment-enforced: run exactly one promotion service instance against the SQLite store, and drain the previous instance before starting another. This writer serializes publications only inside one process; it provides no cross-process fencing and never claims any.';

export interface PromotionCheckRunReader {
  listCheckRuns(
    revision: string,
    checkName?: string,
  ): Promise<readonly GitHubCheckRun[]>;
}

function newestCheckRun(
  runs: readonly GitHubCheckRun[],
  name: string,
): GitHubCheckRun | null {
  let newest: GitHubCheckRun | null = null;
  for (const run of runs) {
    if (run.name !== name) continue;
    if (newest === null || run.id > newest.id) newest = run;
  }
  return newest;
}

function checkPrerequisite(run: GitHubCheckRun): PromotionPrerequisite {
  if (run.status !== 'completed')
    return {
      name: run.name,
      status: 'pending',
      details: `CHECK_STATUS_${run.status.toUpperCase()}`,
    };
  if (run.conclusion === 'success') {
    return { name: run.name, status: 'success' };
  }
  return {
    name: run.name,
    status: 'failure',
    details: `CHECK_CONCLUSION_${(run.conclusion ?? 'MISSING').toUpperCase()}`,
  };
}

/**
 * Refuse any check-run answer that is not for the exact candidate revision.
 * GitHub's endpoint is commit-scoped; a mismatched row means the resolver
 * cannot be trusted for this candidate.
 */
function checksArePinnedToCandidate(
  runs: readonly GitHubCheckRun[],
  candidateRevision: string,
): boolean {
  return runs.every(
    (run) =>
      (run.name !== PROMOTION_REQUIRED_CHECK_NAME &&
        run.name !== PROMOTION_VERIFICATION_CHECK_NAME) ||
      run.headSha === candidateRevision,
  );
}

/**
 * Require the exact candidate's `Test & Build Gate` to be a completed
 * success. `Insights Verification` must also succeed when it is present; when
 * absent it contributes no prerequisite (the gate has other coverage checks).
 * Pending, failed, missing, ambiguous-SHA and API-error outcomes fail closed.
 */
export function createPromotionPrerequisiteResolver(
  github: PromotionCheckRunReader,
): PromotionPrerequisiteResolver {
  return async (input) => {
    let runs: readonly GitHubCheckRun[];
    try {
      runs = await github.listCheckRuns(input.candidateRevision);
    } catch {
      return [
        {
          name: PROMOTION_REQUIRED_CHECK_NAME,
          status: 'failure',
          details: 'CHECK_LOOKUP_FAILED',
        },
      ];
    }
    if (!checksArePinnedToCandidate(runs, input.candidateRevision)) {
      return [
        {
          name: PROMOTION_REQUIRED_CHECK_NAME,
          status: 'failure',
          details: 'CHECK_SHA_MISMATCH',
        },
        {
          name: PROMOTION_VERIFICATION_CHECK_NAME,
          status: 'failure',
          details: 'CHECK_SHA_MISMATCH',
        },
      ];
    }

    const required = newestCheckRun(runs, PROMOTION_REQUIRED_CHECK_NAME);
    if (!required) {
      return [
        {
          name: PROMOTION_REQUIRED_CHECK_NAME,
          status: 'failure',
          details: 'CHECK_MISSING',
        },
      ];
    }
    const prerequisites: PromotionPrerequisite[] = [
      checkPrerequisite(required),
    ];
    const verification = newestCheckRun(
      runs,
      PROMOTION_VERIFICATION_CHECK_NAME,
    );
    if (verification) prerequisites.push(checkPrerequisite(verification));
    return prerequisites;
  };
}

/**
 * Serialize publication tasks inside this process. Cross-process exclusion
 * remains a deployment requirement: exactly one instance and overlap drain.
 */
export function createSingleProcessPublicationWriter(): PromotionPublicationWriter {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    serialize<T>(task: () => Promise<T>): Promise<T> {
      const run = tail.then(task);
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

export interface PromotionStateResolverDependencies {
  readonly validator: SynchronousPromotionValidatorAdapter;
  readonly getReport: (reportId: string) => PromotionReportRecord | null;
  readonly listReports: () => readonly PromotionReportRecord[];
  /** Test seam; production uses the trusted promotion-inputs derivation. */
  readonly deriveInputs?: (
    options: PromotionInputDerivationOptions,
  ) => DerivedPromotionCandidateInputs;
}

function latestReportFor(
  reports: readonly PromotionReportRecord[],
  candidateRevision: string,
  baseRevision: string,
  target: {
    readonly repository: string;
    readonly candidateBranch: string;
    readonly baseBranch: string;
    readonly channel: string;
  },
): PromotionReportRecord | null {
  let latest: PromotionReportRecord | null = null;
  for (const report of reports) {
    if (
      report.candidateRevision !== candidateRevision ||
      report.baseRevision !== baseRevision ||
      report.target.repository !== target.repository ||
      report.target.candidateBranch !== target.candidateBranch ||
      report.target.baseBranch !== target.baseBranch ||
      report.target.channel !== target.channel
    )
      continue;
    if (
      latest === null ||
      report.createdAtMs > latest.createdAtMs ||
      (report.createdAtMs === latest.createdAtMs &&
        report.reportId > latest.reportId)
    )
      latest = report;
  }
  return latest;
}

/**
 * Rebuild the exact current state from trusted local Git and tool bytes.
 *
 * All content-bound fields (target, refs, metadata, bundle, target binding,
 * source closure, relevant inputs and policy digests) are re-derived and the
 * stored report must match them by `assertPromotionReportMatchesDerivedInputs`.
 * `intendedUse` and the production OMP provider are pinned from trusted
 * configuration, never from the report. Evidence and engine identities are
 * report provenance fields that cannot be reproduced offline while the OMP
 * provider is blocked; they are used only after the independent match passes.
 */
export function createPromotionCurrentStateResolver(
  config: PromotionServiceConfig,
  dependencies: PromotionStateResolverDependencies,
): PromotionCurrentStateResolver {
  const deriveInputs =
    dependencies.deriveInputs ?? derivePromotionCandidateInputs;
  return async (input) => {
    const target = {
      repository: config.repository,
      candidateBranch: config.candidateBranch,
      baseBranch: config.baseBranch,
      channel: config.channel,
    } as const;
    if (
      input.repository !== config.repository ||
      input.candidateBranch !== config.candidateBranch ||
      input.baseBranch !== config.baseBranch
    )
      throw new Error('PROMOTION_CURRENT_STATE_TARGET_MISMATCH');

    const derivation = config.derivation;
    const derived = deriveInputs({
      repositoryRoot: derivation.repositoryRoot,
      target,
      ...(derivation.datasetPath === undefined
        ? {}
        : { datasetPath: derivation.datasetPath }),
      metadataPath: derivation.metadataPath,
      bundlePath: derivation.bundlePath,
      targetBindingPath: derivation.targetBindingPath,
      bundleVersion: derivation.bundleVersion,
      promptPath: derivation.promptPath,
      schemaPath: derivation.schemaPath,
      modelConfigPath: derivation.modelConfigPath,
      policyPath: derivation.policyPath,
      source: {
        requiredPaths: derivation.sourceRequiredPaths,
        sharedDirectories: derivation.sourceSharedDirectories,
      },
      expectedCandidateRevision: input.candidateRevision,
      expectedBaseRevision: input.baseRevision,
    });

    const validation = dependencies.validator.validate({
      target: derived.target,
      candidateRevision: derived.candidateRevision,
      baseRevision: derived.baseRevision,
      relevantInputs: derived.inputs,
      metadata: derived.metadataFile,
      bundle: derived.bundleFile,
      targetBinding: derived.targetBindingFile,
    });
    if (validation.status !== 'passed')
      throw new Error('PROMOTION_VALIDATION_FAILED');

    const report = input.reportId
      ? dependencies.getReport(input.reportId)
      : latestReportFor(
          dependencies.listReports(),
          input.candidateRevision,
          input.baseRevision,
          target,
        );
    if (!report) throw new Error('PROMOTION_REPORT_MISSING');

    const reportIntent = report.report.intendedUse;
    const reportProvider = report.report.reviewProvider;
    if (reportIntent !== config.intendedUse)
      throw new Error('PROMOTION_INTENDED_USE_MISMATCH');
    if (
      reportProvider.kind !== config.reviewProvider.kind ||
      reportProvider.production !== config.reviewProvider.production ||
      reportProvider.identityDigest !== config.reviewProvider.identityDigest
    )
      throw new Error('PROMOTION_REVIEW_PROVIDER_MISMATCH');

    assertPromotionReportMatchesDerivedInputs(report.report, derived);

    const digestFor = (kind: PromotionInputKind): string => {
      const entry = derived.inputs.find(
        (inputEntry) => inputEntry.kind === kind,
      );
      if (!entry) throw new Error(`PROMOTION_INPUT_MISSING_${kind}`);
      return entry.sha256;
    };
    const currentInput: PromotionCurrentStateDerivationInput = {
      target: derived.target,
      candidateRevision: derived.candidateRevision,
      baseRevision: derived.baseRevision,
      intendedUse: config.intendedUse,
      reviewProvider: config.reviewProvider,
      inputs: derived.inputs,
      metadata: {
        path: derived.metadata.path,
        sha256: derived.metadata.sha256,
      },
      bundle: {
        version: derived.bundle.version,
        sha256: derived.bundle.sha256,
      },
      targetFingerprint: derived.targetBinding.sha256,
      sourceClosureFingerprint: derived.sourceClosure.fingerprint,
      validation,
      evidenceDigest: report.report.evidenceDigest,
      engine: report.report.engine,
      promptPolicyDigest: digestFor('prompt'),
      schemaPolicyDigest: digestFor('schema'),
      modelConfigDigest: digestFor('model-config'),
      enforcementPolicyDigest: digestFor('policy'),
    };
    return derivePromotionCurrentState(currentInput);
  };
}

// ============================================================================
// Runtime composition
// ============================================================================

/** The gate and detection surfaces the HTTP layer needs. */
export interface PromotionServiceApp {
  handleWebhook(
    request: PromotionWebhookRequest,
  ): Promise<PromotionWebhookResult>;
  reconcile(options?: { reportId?: string }): Promise<PromotionGateResult>;
  revalidate(): Promise<PromotionGateResult>;
}

export interface PromotionServiceDetection {
  handlePush(request: PromotionPushRequest): Promise<PromotionDetectionOutcome>;
}

export interface PromotionServiceRuntimeOptions {
  readonly githubFetch?: GitHubFetch;
  readonly now?: () => number;
  /** Test seam for the durable store; production uses `createPromotionStore`. */
  readonly store?: PromotionStore;
  readonly app?: PromotionServiceApp;
  readonly detection?: PromotionServiceDetection;
  /** Test seam for the deterministic validator adapter. */
  readonly validator?: SynchronousPromotionValidatorAdapter;
  /** Test seam for the trusted Git derivation. */
  readonly deriveInputs?: (
    options: PromotionInputDerivationOptions,
  ) => DerivedPromotionCandidateInputs;
  /** Test seam for GitHub check-run reads. */
  readonly checks?: PromotionCheckRunReader;
  /** Test seam for the publication serialization boundary. */
  readonly publicationWriter?: PromotionPublicationWriter;
  /**
   * Schedules gate reconciliation after the detection lease is released.
   * The default defers with `setImmediate`; it must never run synchronously
   * inside the scheduler's enqueue callback.
   */
  readonly dispatch?: (target: PromotionDetectionTarget) => void;
}

export interface PromotionServiceRuntime {
  readonly config: PromotionServiceConfig;
  readonly store: PromotionStore;
  readonly github: GitHubPromotionClient;
  readonly app: PromotionServiceApp;
  readonly detection: PromotionServiceDetection;
  readonly service: PromotionService;
  close(): void;
}

export function createPromotionRuntime(
  config: PromotionServiceConfig,
  options: PromotionServiceRuntimeOptions = {},
): PromotionServiceRuntime {
  const now = options.now ?? Date.now;
  const github =
    options.githubFetch !== undefined
      ? new GitHubPromotionClient({
          appId: config.appId,
          installationId: config.installationId,
          privateKeyPem: config.privateKeyPem,
          repository: config.repository,
          fetch: options.githubFetch,
          now,
        })
      : new GitHubPromotionClient({
          appId: config.appId,
          installationId: config.installationId,
          privateKeyPem: config.privateKeyPem,
          repository: config.repository,
          now,
        });
  const store =
    options.store ??
    createPromotionStore(config.sqlitePath, {
      enrollment: config.enrollment,
      migrationNowMs: now(),
    });
  try {
    return composeRuntime(config, options, now, github, store);
  } catch (error) {
    if (options.store === undefined) store.close();
    throw error;
  }
}

function composeRuntime(
  config: PromotionServiceConfig,
  options: PromotionServiceRuntimeOptions,
  now: () => number,
  github: GitHubPromotionClient,
  store: PromotionStore,
): PromotionServiceRuntime {
  const validator =
    options.validator ??
    createPromotionValidatorAdapter({
      repositoryRoot: config.derivation.repositoryRoot,
      ...(config.derivation.datasetPath === undefined
        ? {}
        : { datasetPath: config.derivation.datasetPath }),
      validatorSourcePaths: config.derivation.validatorSourcePaths,
      ...(config.derivation.validatorVersion === undefined
        ? {}
        : { expectedValidatorVersion: config.derivation.validatorVersion }),
      ...(config.derivation.validatorDigest === undefined
        ? {}
        : { expectedValidatorDigest: config.derivation.validatorDigest }),
    });
  const app =
    options.app ??
    new PromotionApp({
      github,
      store,
      repository: config.repository,
      webhookSecret: config.webhookSecret,
      trustedBotUserId: config.trustedBotUserId,
      leaseHolderId: config.leaseHolderId,
      channel: config.channel,
      resolveCurrentState: createPromotionCurrentStateResolver(config, {
        validator,
        getReport: (reportId) => store.getReport(reportId),
        listReports: () => store.listReports(),
        ...(options.deriveInputs === undefined
          ? {}
          : { deriveInputs: options.deriveInputs }),
      }),
      resolvePrerequisites: createPromotionPrerequisiteResolver(
        options.checks ?? github,
      ),
      // Serialized in-process publication plus the explicit deployment
      // requirement above: exactly one instance, previous one drained. No
      // cross-process fencing is claimed. The production OMP provider
      // remains blocked; this service never invokes providers.
      publicationWriter:
        options.publicationWriter ?? createSingleProcessPublicationWriter(),
      now,
    });
  const dispatch =
    options.dispatch ??
    ((_target: PromotionDetectionTarget): void => {
      // The scheduler holds the target lease while the enqueue callback runs,
      // so reconciliation must be queued, never awaited. Report ingestion is
      // out of band; this only re-evaluates the already-ingested report.
      setImmediate(() => {
        void app.reconcile().catch(() => {
          // Failure is recorded by the gate/store; the scheduler has already
          // released its lease and completion is never inferred from it.
        });
      });
    });
  const detection =
    options.detection ??
    createPromotionDetectionScheduler({
      repository: config.repository,
      webhookSecret: config.webhookSecret,
      github,
      store,
      holderId: config.holderId,
      channel: config.channel,
      now,
      enqueue: (target) => {
        dispatch(target);
      },
    });
  const service = createPromotionService(
    { port: config.port },
    { app, detection, close: () => store.close() },
  );
  return {
    config,
    store,
    github,
    app,
    detection,
    service,
    close: () => {
      service.close();
    },
  };
}

// ============================================================================
// HTTP service
// ============================================================================

export interface PromotionServiceHttpOptions {
  readonly port: number;
  readonly maxBodyBytes?: number;
}

export interface PromotionServiceDependencies {
  readonly app: PromotionServiceApp;
  readonly detection: PromotionServiceDetection;
  readonly close?: () => void;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} as const;

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function webhookSignatureRejection(error: unknown): number {
  if (error instanceof WebhookVerificationError) {
    return error.reason === 'invalid-signature' ? 401 : 400;
  }
  if (error instanceof PromotionDetectionError) {
    switch (error.code) {
      case 'invalid-configuration':
      case 'invalid-delivery':
      case 'invalid-operator':
      case 'untrusted-ref':
      case 'deleted-ref':
      case 'head-not-a-commit':
      case 'head-resolution-failed':
      case 'candidate-head-unresolved':
      case 'delivery-conflict':
        return 400;
      default:
        return 500;
    }
  }
  return 500;
}

function appRejectionStatus(reason: string | null): number {
  if (reason === 'WEBHOOK_INVALID_SIGNATURE') return 401;
  if (reason !== null && reason.startsWith('WEBHOOK_')) return 400;
  return 500;
}

export class PromotionService {
  readonly port: number;
  readonly maxBodyBytes: number;
  private readonly app: PromotionServiceApp;
  private readonly detection: PromotionServiceDetection;
  private readonly closeRuntime: () => void;
  private closed = false;

  constructor(
    options: PromotionServiceHttpOptions,
    dependencies: PromotionServiceDependencies,
  ) {
    if (
      typeof options?.port !== 'number' ||
      !Number.isSafeInteger(options.port) ||
      options.port <= 0 ||
      options.port > 65535
    )
      throw new TypeError('Promotion service port must be 1-65535');
    if (
      typeof dependencies?.app?.handleWebhook !== 'function' ||
      typeof dependencies.app.reconcile !== 'function' ||
      typeof dependencies.app.revalidate !== 'function'
    )
      throw new TypeError('Promotion service requires the gate app');
    if (typeof dependencies?.detection?.handlePush !== 'function')
      throw new TypeError('Promotion service requires push detection');
    if (
      dependencies.close !== undefined &&
      typeof dependencies.close !== 'function'
    )
      throw new TypeError('Promotion service close hook is invalid');
    this.port = options.port;
    this.maxBodyBytes =
      options.maxBodyBytes ?? PROMOTION_SERVICE_MAX_BODY_BYTES;
    if (!Number.isSafeInteger(this.maxBodyBytes) || this.maxBodyBytes <= 0)
      throw new TypeError('Promotion service body limit is invalid');
    this.app = dependencies.app;
    this.detection = dependencies.detection;
    this.closeRuntime = dependencies.close ?? (() => {});
  }

  /** Idempotent runtime close. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeRuntime();
  }

  async fetch(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResponse(400, { error: 'invalid_request' });
    }

    if (url.pathname === '/healthz') {
      if (request.method !== 'GET')
        return jsonResponse(
          405,
          { error: 'method_not_allowed' },
          { allow: 'GET' },
        );
      return jsonResponse(200, { status: 'ok' });
    }

    if (url.pathname !== '/webhook')
      return jsonResponse(404, { error: 'not_found' });
    if (request.method !== 'POST')
      return jsonResponse(
        405,
        { error: 'method_not_allowed' },
        { allow: 'POST' },
      );

    const headers = request.headers;
    if (!headers.get('x-hub-signature-256'))
      return jsonResponse(401, {
        status: 'rejected',
        reason: 'missing_signature',
      });
    if (!headers.get('x-github-delivery'))
      return jsonResponse(400, {
        status: 'rejected',
        reason: 'missing_delivery',
      });

    const declaredLength = headers.get('content-length');
    if (declaredLength !== null) {
      const length = Number(declaredLength);
      if (!Number.isSafeInteger(length) || length < 0)
        return jsonResponse(400, {
          status: 'rejected',
          reason: 'invalid_length',
        });
      if (length > this.maxBodyBytes)
        return jsonResponse(413, { error: 'payload_too_large' });
    }

    let bytes: Uint8Array;
    try {
      const reader = request.body?.getReader();
      if (!reader) {
        bytes = new Uint8Array(await request.arrayBuffer());
      } else {
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          total += value.byteLength;
          if (total > this.maxBodyBytes) {
            await reader.cancel();
            return jsonResponse(413, { error: 'payload_too_large' });
          }
          chunks.push(value);
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
    } catch {
      return jsonResponse(400, {
        status: 'rejected',
        reason: 'unreadable_body',
      });
    }
    if (bytes.byteLength === 0)
      return jsonResponse(400, { status: 'rejected', reason: 'empty_body' });
    if (bytes.byteLength > this.maxBodyBytes)
      return jsonResponse(413, { error: 'payload_too_large' });

    const webhookRequest: PromotionWebhookRequest = {
      headers,
      rawBody: bytes,
    };

    if (headers.get('x-github-event')?.toLowerCase() !== 'push')
      return this.dispatchApp(webhookRequest);

    try {
      const outcome = await this.detection.handlePush({
        headers,
        rawBody: bytes,
      });
      return jsonResponse(202, {
        status: outcome.status,
        completed: outcome.completed,
      });
    } catch (error) {
      // A verified push to `main` (or another untrusted ref) is not detection
      // work; the gate app re-verifies and handles a base-ref change itself.
      if (
        error instanceof PromotionDetectionError &&
        (error.code === 'untrusted-ref' || error.code === 'deleted-ref')
      )
        return this.dispatchApp(webhookRequest);
      return jsonResponse(webhookSignatureRejection(error), {
        status: 'rejected',
      });
    }
  }

  private async dispatchApp(
    request: PromotionWebhookRequest,
  ): Promise<Response> {
    try {
      const result = await this.app.handleWebhook(request);
      if (result.status === 'rejected') {
        return jsonResponse(appRejectionStatus(result.reason), {
          status: 'rejected',
          reason: result.reason,
        });
      }
      return jsonResponse(202, {
        status: result.status,
        duplicate: result.status === 'duplicate',
      });
    } catch {
      return jsonResponse(500, { status: 'error' });
    }
  }
}

export function createPromotionService(
  options: PromotionServiceHttpOptions,
  dependencies: PromotionServiceDependencies,
): PromotionService {
  return new PromotionService(options, dependencies);
}

// ============================================================================
// CLI
// ============================================================================

export interface PromotionServerHandle {
  readonly port: number;
  stop(): void | Promise<void>;
}

export type PromotionServerFactory = (options: {
  readonly port: number;
  readonly fetch: (request: Request) => Promise<Response>;
}) => PromotionServerHandle;

export interface PromotionServiceCliDependencies {
  readonly stdout?: (message: string) => void;
  readonly stderr?: (message: string) => void;
  readonly loadConfig?: (path: string) => PromotionServiceConfig;
  readonly createRuntime?: (
    config: PromotionServiceConfig,
  ) => PromotionServiceRuntime;
  readonly serve?: PromotionServerFactory;
  /** Resolves when a shutdown signal is received (or immediately in tests). */
  readonly waitForShutdown?: () => Promise<void>;
}

interface ParsedArguments {
  readonly command: string;
  readonly configPath: string;
}

function parseArguments(argv: readonly string[]): ParsedArguments | null {
  const [command, ...rest] = argv;
  if (command === undefined) return null;
  if (command !== 'serve' && command !== 'revalidate') return null;
  let configPath: string | null = null;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index]!;
    if (argument === '--config') {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith('--') || configPath !== null)
        return null;
      configPath = value;
      index += 1;
    } else {
      return null;
    }
  }
  if (configPath === null) return null;
  return { command, configPath };
}

function bunServerFactory(options: {
  readonly port: number;
  readonly fetch: (request: Request) => Promise<Response>;
}): PromotionServerHandle {
  const server = Bun.serve({
    port: options.port,
    hostname: '127.0.0.1',
    fetch: options.fetch,
  });
  return {
    port: server.port ?? options.port,
    stop: () => {
      server.stop(true);
    },
  };
}

async function runServe(
  runtime: PromotionServiceRuntime,
  dependencies: PromotionServiceCliDependencies,
  stdout: (message: string) => void,
): Promise<number> {
  const serve = dependencies.serve ?? bunServerFactory;
  let server: PromotionServerHandle;
  try {
    server = serve({
      port: runtime.config.port,
      fetch: (request) => runtime.service.fetch(request),
    });
  } catch (error) {
    runtime.close();
    throw error;
  }
  stdout(
    JSON.stringify({
      status: 'listening',
      port: server.port,
      repository: runtime.config.repository,
    }),
  );

  let stopping = false;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      await server.stop();
    } finally {
      runtime.close();
    }
  };

  if (dependencies.waitForShutdown) {
    try {
      await dependencies.waitForShutdown();
    } finally {
      await shutdown();
    }
    return 0;
  }

  const { promise: signal, resolve: onSignal } = Promise.withResolvers<void>();
  const stopOnSignal = (): void => {
    process.removeListener('SIGINT', stopOnSignal);
    process.removeListener('SIGTERM', stopOnSignal);
    onSignal();
  };
  process.once('SIGINT', stopOnSignal);
  process.once('SIGTERM', stopOnSignal);
  try {
    await signal;
  } finally {
    await shutdown();
  }
  return 0;
}

/**
 * Execute one CLI invocation and return the process exit code.
 *
 * 0 = success (or a successful revalidation), 1 = gate failed closed during
 * `revalidate`, 2 = usage, configuration, startup or runtime error.
 */
export async function runPromotionServiceCli(
  argv: readonly string[],
  dependencies: PromotionServiceCliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? ((message) => console.log(message));
  const stderr = dependencies.stderr ?? ((message) => console.error(message));
  if (
    argv.length === 1 &&
    (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help')
  ) {
    stdout(PROMOTION_SERVICE_USAGE);
    return 0;
  }
  const parsed = parseArguments(argv);
  if (!parsed) {
    stderr(PROMOTION_SERVICE_USAGE);
    return 2;
  }

  const loadConfig = dependencies.loadConfig ?? loadPromotionServiceConfig;
  const createRuntime = dependencies.createRuntime ?? createPromotionRuntime;

  let runtime: PromotionServiceRuntime;
  try {
    const config = loadConfig(parsed.configPath);
    runtime = createRuntime(config);
  } catch (error) {
    stderr(
      `promotion service startup failed: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
    return 2;
  }

  try {
    if (parsed.command === 'serve') {
      return await runServe(runtime, dependencies, stdout);
    }
    const result = await runtime.app.revalidate();
    stdout(
      JSON.stringify({
        status: result.gateStatus,
        ok: result.ok,
        reason: result.reason,
      }),
    );
    return result.ok ? 0 : 1;
  } catch (error) {
    stderr(
      `promotion service failed: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
    return 2;
  } finally {
    runtime.close();
  }
}

if (import.meta.main) {
  const exitCode = await runPromotionServiceCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
