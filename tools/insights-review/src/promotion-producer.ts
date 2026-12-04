// Trusted promotion-report producer (plans 07 and 12).
//
// The pure contract in `promotion-report.ts` binds caller-supplied bytes. This
// module is the orchestration boundary that *derives* those bytes from pinned
// immutable candidate inputs through an injected read-only resolver, invokes a
// deterministic validator and a separate review-engine adapter, and signs the
// resulting canonical envelope with a dedicated Ed25519 producer key. The
// report binds `intendedUse` and the adapter-declared `reviewProvider` identity;
// only a real-approval report from a production OMP adapter is approvable, and
// report-layer verification still treats every signed envelope as non-
// authorizing on its own.
//
// It deliberately performs no GitHub write, provider transport, network or
// filesystem work of its own: every dependency is an injected seam. The
// producer holds no GitHub App/installation token and cannot publish, merge or
// release. Real OMP execution remains governed by the provider adapter; when
// that adapter reports `OMP_EXECUTION_BLOCKED`, the producer propagates the
// block and returns no report rather than fabricating success.

import { assertFullCommit } from './git';
import { isSha256Hex, assertDatasetRelativePath, sha256Hex } from './paths';
import { OMP_EXECUTION_BLOCKED } from './provider/omp';
import {
  buildPromotionReport,
  promotionRelevantInputFingerprint,
  signPromotionReport,
} from './promotion-report';
import type {
  PromotionBundleIdentity,
  PromotionEngineIdentity,
  PromotionInput,
  PromotionInputKind,
  PromotionIntendedUse,
  PromotionMetadataIdentity,
  PromotionReport,
  PromotionReportEnvelope,
  PromotionResearchInput,
  PromotionReviewProvider,
  PromotionSourceClosure,
  PromotionTarget,
  PromotionValidationResult,
  PromotionVerdictReference,
} from './promotion-report';
import type { Clock } from './types';

export type {
  PromotionIntendedUse,
  PromotionReviewProvider,
  PromotionReviewProviderKind,
} from './promotion-report';

/** Stable failure codes; every failure leaves no envelope. */
export type PromotionProducerErrorCode =
  | 'INVALID_OPTIONS'
  | 'TARGET_MISMATCH'
  | 'REF_INVALID'
  | 'REF_MOVED'
  | 'REF_RESOLUTION_FAILED'
  | 'CANDIDATE_INPUT_MISMATCH'
  | 'MISSING_INPUT'
  | 'DUPLICATE_INPUT'
  | 'SOURCE_CLOSURE_INCOMPLETE'
  | 'SOURCE_CLOSURE_MISMATCH'
  | 'BUILD_IDENTITY_UNAVAILABLE'
  | 'TARGET_BINDING_UNAVAILABLE'
  | 'TARGET_BINDING_MISMATCH'
  | 'VALIDATION_FAILED'
  | 'REVIEW_FAILED'
  | 'EVIDENCE_MISSING'
  | 'FAKE_PROVIDER_FOR_REAL_APPROVAL'
  | 'OMP_EXECUTION_BLOCKED'
  | 'STALE_FINGERPRINT'
  | 'SIGNER_UNAVAILABLE'
  | 'REPORT_BUILD_FAILED';

export class PromotionProducerError extends Error {
  readonly code: PromotionProducerErrorCode;
  readonly reasons: readonly string[];

  constructor(
    code: PromotionProducerErrorCode,
    message: string,
    reasons: readonly string[] = [],
  ) {
    super(message);
    this.name = 'PromotionProducerError';
    this.code = code;
    this.reasons = Object.freeze([...reasons]);
  }
}

function fail(
  code: PromotionProducerErrorCode,
  message: string,
  reasons: readonly string[] = [],
): never {
  throw new PromotionProducerError(code, message, reasons);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const INPUT_KINDS: Record<PromotionInputKind, true> = {
  'research-delta': true,
  'compiled-metadata': true,
  bundle: true,
  registry: true,
  schema: true,
  policy: true,
  prompt: true,
  'model-config': true,
  source: true,
  'artifact-evidence': true,
  workflow: true,
};

const VALIDATION_STATUSES: Record<string, true> = {
  passed: true,
  failed: true,
  blocked: true,
  error: true,
};

const RESEARCH_STATUSES: Record<string, true> = {
  completed: true,
  blocked: true,
  error: true,
};

const FORBIDDEN_OPTION_KEYS = [
  'githubToken',
  'githubAppPrivateKey',
  'installationToken',
  'writeToken',
  'publishToken',
] as const;

const FULL_COMMIT = /^[0-9a-f]{40}$/;
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/;

/** Exact bytes a candidate revision pins for one relevant input. */
export interface PromotionCandidateInput {
  readonly path: string;
  readonly kind: PromotionInputKind;
  /** Expected SHA-256 from the pinned candidate manifest. Checked, not trusted. */
  readonly sha256: string;
}

/**
 * Trusted, read-only view of the protected candidate/base refs. Implementations
 * must resolve `dev`/`main` independently of the report and read exact blob
 * bytes at a full commit; they must never fetch or write.
 */
export interface PromotionProducerResolver {
  readonly repository: string;
  resolveBranch(branch: string): Promise<string> | string;
  readBlob(revision: string, path: string): Promise<Uint8Array> | Uint8Array;
}

/** One candidate input plus its exact bytes, for eager deterministic validation. */
export interface PromotionCandidateFile {
  readonly path: string;
  readonly kind: PromotionInputKind;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface PromotionValidatorInput {
  readonly target: PromotionTarget;
  readonly candidateRevision: string;
  readonly baseRevision: string;
  readonly relevantInputs: readonly PromotionInput[];
  readonly metadata: PromotionCandidateFile;
  readonly bundle: PromotionCandidateFile & { readonly version: string };
  readonly targetBinding: PromotionCandidateFile;
}

/** Existing deterministic validator seam; never a model/provider call. */
export interface PromotionValidatorAdapter {
  readonly version: string;
  readonly digest: string;
  validate(
    input: PromotionValidatorInput,
  ): Promise<PromotionValidationResult> | PromotionValidationResult;
}

export interface PromotionReviewEngineInput {
  readonly target: PromotionTarget;
  readonly candidateRevision: string;
  readonly baseRevision: string;
  readonly relevantInputs: readonly PromotionInput[];
  readonly metadata: PromotionMetadataIdentity;
  readonly bundle: PromotionBundleIdentity;
  readonly targetFingerprint: string;
  readonly sourceClosure: PromotionSourceClosure;
  readonly validation: PromotionValidationResult;
  readonly promptPolicyDigest: string;
  readonly schemaPolicyDigest: string;
  readonly modelConfigDigest: string;
  readonly enforcementPolicyDigest: string;
}

/**
 * Advisory research result from a separate review-engine adapter. Verdicts are
 * retained as advisory references; this producer cannot attest reviewer
 * identity, independence or acceptance.
 *
 * The adapter is a trusted dependency seam. The producer validates only the
 * shape and digest of the adapter-declared provider identity; a fixture adapter
 * that claims `kind:'omp'`/`production:true` is a harness violation, not
 * authenticated evidence. Callers must inject the reviewed production adapter.
 */
export interface PromotionReviewEngineResult {
  readonly provider: PromotionReviewProvider;
  readonly evidenceDigest: string;
  readonly research: PromotionResearchInput;
}

/** Separate review-engine adapter; the producer never calls a provider itself. */
export interface PromotionReviewEngineAdapter {
  readonly version: string;
  readonly digest: string;
  review(
    input: PromotionReviewEngineInput,
  ): Promise<PromotionReviewEngineResult> | PromotionReviewEngineResult;
}

export interface PromotionBundleRequest {
  readonly version: string;
  /** Repository-relative candidate path carrying the exact bundle bytes. */
  readonly path: string;
}

export interface PromotionTargetBindingRequest {
  readonly path: string;
  readonly sha256: string;
}

/**
 * Independently derived source closure. `paths` must equal the complete set of
 * `source` candidate inputs; `fingerprint` is checked against the recomputed
 * sorted path/content-digest manifest. The report still records the contract's
 * honest `unverified` label because the pure builder cannot authenticate it.
 */
export interface PromotionSourceClosureRequest {
  readonly paths: readonly string[];
  readonly fingerprint: string;
  readonly provenance: 'trusted-read-only-resolver';
}

export interface PromotionProducerSigner {
  readonly signerId: string;
  /** Dedicated Ed25519 producer key. Never a GitHub App/installation token. */
  readonly privateKeyPem: string;
}

export interface PromotionProducerOptions {
  readonly target: PromotionTarget;
  readonly resolver: PromotionProducerResolver;
  readonly candidateInputs: readonly PromotionCandidateInput[];
  readonly metadataPath: string;
  readonly bundle: PromotionBundleRequest;
  readonly targetBinding: PromotionTargetBindingRequest;
  readonly sourceClosure: PromotionSourceClosureRequest;
  readonly validator: PromotionValidatorAdapter;
  readonly reviewEngine: PromotionReviewEngineAdapter;
  readonly signer?: PromotionProducerSigner;
  readonly clock: Clock;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  /**
   * `real-approval` refuses fake/non-production providers and requires an
   * OMP production identity digest. `controlled-test` permits an offline
   * fixture provider and produces a signed but non-approvable envelope.
   *
   * Provider identity is adapter-declared. Only a reviewed production adapter
   * can establish it; a fixture adapter that claims production is a harness
   * violation, never authenticated evidence.
   */
  readonly intendedUse: PromotionIntendedUse;
  /** Optional carried-forward approval binding; a mismatch fails closed. */
  readonly expectedRelevantInputFingerprint?: string;
  readonly expectedReviewedRelevantInputFingerprint?: string;
}

function repositoryPath(value: unknown, label: string): string {
  try {
    return assertDatasetRelativePath(value, label);
  } catch (error) {
    return fail('INVALID_OPTIONS', `${label}: ${errorMessage(error)}`);
  }
}

function commit(value: unknown, label: string): string {
  try {
    return assertFullCommit(typeof value === 'string' ? value : '');
  } catch (error) {
    return fail('REF_INVALID', `${label}: ${errorMessage(error)}`);
  }
}

function sha256(value: unknown, label: string): string {
  if (!isSha256Hex(value))
    fail('INVALID_OPTIONS', `${label} must be 64 lowercase hex characters`);
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    !value.isWellFormed()
  )
    fail('INVALID_OPTIONS', `${label} must be a non-empty string`);
  return value;
}

function iso(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value))
    fail('INVALID_OPTIONS', `${label} must be a canonical UTC timestamp`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed))
    fail('INVALID_OPTIONS', `${label} is not a valid timestamp`);
  return value;
}

function kind(value: unknown, label: string): PromotionInputKind {
  if (typeof value !== 'string' || !Object.hasOwn(INPUT_KINDS, value))
    fail('INVALID_OPTIONS', `${label} is not a recognized input kind`);
  return value as PromotionInputKind;
}

function parseIntendedUse(value: unknown): PromotionIntendedUse {
  if (value !== 'real-approval' && value !== 'controlled-test')
    fail(
      'INVALID_OPTIONS',
      'intendedUse must be real-approval or controlled-test',
    );
  return value;
}

function bytes(value: unknown, label: string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return new TextEncoder().encode(value);
  fail('CANDIDATE_INPUT_MISMATCH', `${label} did not return bytes`);
}

function comparePaths(a: PromotionInput, b: PromotionInput): number {
  return Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
}

function normalizeTarget(value: unknown): PromotionTarget {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail('INVALID_OPTIONS', 'target must be an object');
  const record = value as Record<string, unknown>;
  const target: PromotionTarget = {
    repository: nonEmptyString(record.repository, 'target.repository'),
    candidateBranch: nonEmptyString(
      record.candidateBranch,
      'target.candidateBranch',
    ),
    baseBranch: nonEmptyString(record.baseBranch, 'target.baseBranch'),
    channel: nonEmptyString(record.channel, 'target.channel'),
  };
  if (target.candidateBranch === target.baseBranch)
    fail('INVALID_OPTIONS', 'candidate and base branches must differ');
  return target;
}

function checkForbiddenOptions(options: PromotionProducerOptions): void {
  if (options === null || typeof options !== 'object')
    fail('INVALID_OPTIONS', 'producer options must be an object');
  for (const key of FORBIDDEN_OPTION_KEYS) {
    if (Object.hasOwn(options, key))
      fail(
        'INVALID_OPTIONS',
        `producer options must not carry GitHub credentials: ${key}`,
      );
  }
}

function normalizeClosurePaths(
  sourceClosure: PromotionSourceClosureRequest,
): string[] {
  if (sourceClosure === null || typeof sourceClosure !== 'object')
    fail('SOURCE_CLOSURE_INCOMPLETE', 'source closure is missing');
  if (sourceClosure.provenance !== 'trusted-read-only-resolver')
    fail(
      'SOURCE_CLOSURE_INCOMPLETE',
      'source closure provenance is not a trusted read-only resolver',
    );
  if (!Array.isArray(sourceClosure.paths) || sourceClosure.paths.length === 0)
    fail('SOURCE_CLOSURE_INCOMPLETE', 'source closure paths are empty');
  const seen = new Set<string>();
  const paths: string[] = [];
  for (let index = 0; index < sourceClosure.paths.length; index++) {
    const path = repositoryPath(
      sourceClosure.paths[index],
      `sourceClosure.paths[${index}]`,
    );
    if (seen.has(path))
      fail('DUPLICATE_INPUT', `duplicate source closure path: ${path}`);
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function oneKind(
  inputs: readonly PromotionInput[],
  inputKind: PromotionInputKind,
  label: string,
): PromotionInput {
  const matches = inputs.filter((input) => input.kind === inputKind);
  if (matches.length !== 1)
    fail(
      'MISSING_INPUT',
      `${label} requires exactly one '${inputKind}' input; found ${matches.length}`,
    );
  return matches[0]!;
}

function validateDuration(
  createdAtIso: string,
  expiresAtIso: string,
  nowMs: number,
): void {
  const created = Date.parse(createdAtIso);
  const expires = Date.parse(expiresAtIso);
  if (expires <= created)
    fail('INVALID_OPTIONS', 'expiresAtIso must be after createdAtIso');
  if (!(nowMs >= created && nowMs < expires))
    fail('STALE_FINGERPRINT', 'report validity window does not cover now');
}

function ompBlocked(value: unknown): boolean {
  const message = typeof value === 'string' ? value : errorMessage(value);
  return message.includes(OMP_EXECUTION_BLOCKED);
}

function ompError(): never {
  fail('OMP_EXECUTION_BLOCKED', OMP_EXECUTION_BLOCKED, [OMP_EXECUTION_BLOCKED]);
}

function validateValidatorResult(
  result: unknown,
  validator: PromotionValidatorAdapter,
): PromotionValidationResult {
  if (result === null || typeof result !== 'object' || Array.isArray(result))
    fail('VALIDATION_FAILED', 'validator returned a non-object result');
  const record = result as Record<string, unknown>;
  if (typeof record.status !== 'string' || !VALIDATION_STATUSES[record.status])
    fail('VALIDATION_FAILED', 'validator returned an unknown status');
  if (record.validatorVersion !== validator.version)
    fail('VALIDATION_FAILED', 'validator version does not match its identity');
  if (record.validatorDigest !== validator.digest)
    fail('VALIDATION_FAILED', 'validator digest does not match its identity');
  if (!isSha256Hex(record.resultDigest))
    fail('VALIDATION_FAILED', 'validator resultDigest is not SHA-256');
  if (record.status !== 'passed')
    fail(
      'VALIDATION_FAILED',
      `candidate validation status is ${String(record.status)}`,
      [`VALIDATION_${String(record.status).toUpperCase()}`],
    );
  return {
    status: 'passed',
    validatorVersion: record.validatorVersion as string,
    validatorDigest: record.validatorDigest as string,
    resultDigest: record.resultDigest,
  };
}

function validateReviewResult(
  result: unknown,
  adapter: PromotionReviewEngineAdapter,
  intendedUse: PromotionIntendedUse,
): PromotionReviewEngineResult {
  if (result === null || typeof result !== 'object' || Array.isArray(result))
    fail('REVIEW_FAILED', 'review engine returned a non-object result');
  const record = result as Record<string, unknown>;
  const provider = record.provider;
  if (
    provider === null ||
    typeof provider !== 'object' ||
    Array.isArray(provider)
  )
    fail('REVIEW_FAILED', 'review engine did not identify its provider');
  const providerRecord = provider as Record<string, unknown>;
  const providerKind = providerRecord.kind;
  if (
    providerKind !== 'omp' &&
    providerKind !== 'fake' &&
    providerKind !== 'other'
  )
    fail('REVIEW_FAILED', 'review engine provider kind is unknown');
  const production = providerRecord.production;
  if (typeof production !== 'boolean')
    fail('REVIEW_FAILED', 'review engine provider production flag is missing');
  const providerIdentityDigest = providerRecord.identityDigest;
  if (
    intendedUse === 'real-approval' &&
    !(providerKind === 'omp' && production === true)
  )
    fail(
      'FAKE_PROVIDER_FOR_REAL_APPROVAL',
      'real approval requires a production OMP report, not a fake or non-production provider',
    );
  if (!isSha256Hex(providerIdentityDigest))
    fail(
      'REVIEW_FAILED',
      'review engine provider identityDigest must be SHA-256',
    );
  const evidenceDigest = record.evidenceDigest;
  if (!isSha256Hex(evidenceDigest))
    fail('EVIDENCE_MISSING', 'review engine evidence digest is missing');
  const research = record.research;
  if (
    research === null ||
    typeof research !== 'object' ||
    Array.isArray(research)
  )
    fail('REVIEW_FAILED', 'review engine did not return a research result');
  const researchRecord = research as Record<string, unknown>;
  const researchStatus = researchRecord.status;
  if (typeof researchStatus !== 'string' || !RESEARCH_STATUSES[researchStatus])
    fail('REVIEW_FAILED', 'research status is unknown');
  if (researchStatus !== 'completed' && ompBlocked(researchRecord.result))
    ompError();
  if (researchStatus !== 'completed')
    fail('REVIEW_FAILED', `research status is ${String(researchStatus)}`);
  const researchResult = researchRecord.result;
  if (typeof researchResult !== 'string' || researchResult.trim().length === 0)
    fail('REVIEW_FAILED', 'research result is empty');
  const researchAgent = researchRecord.agent;
  if (typeof researchAgent !== 'string' || researchAgent.trim().length === 0)
    fail('REVIEW_FAILED', 'research agent identity is missing');
  const verdictRefs = researchRecord.verdictRefs;
  if (!Array.isArray(verdictRefs))
    fail('REVIEW_FAILED', 'research verdict references are missing');
  for (let index = 0; index < verdictRefs.length; index++) {
    const reference = verdictRefs[index];
    if (
      reference === null ||
      typeof reference !== 'object' ||
      Array.isArray(reference)
    )
      fail('REVIEW_FAILED', `verdict reference ${index} is malformed`);
    const entry = reference as Record<string, unknown>;
    if (
      typeof entry.id !== 'string' ||
      entry.id.trim().length === 0 ||
      !isSha256Hex(entry.digest)
    )
      fail('REVIEW_FAILED', `verdict reference ${index} is malformed`);
  }
  if (adapter.version.trim().length === 0 || !isSha256Hex(adapter.digest))
    fail('REVIEW_FAILED', 'review engine identity is unavailable');
  return {
    provider: {
      kind: providerKind,
      production,
      identityDigest: providerIdentityDigest,
    },
    evidenceDigest,
    research: {
      status: 'completed',
      agent: researchAgent,
      result: researchResult,
      verdictRefs: verdictRefs as PromotionVerdictReference[],
    },
  };
}

async function resolveRef(
  resolver: PromotionProducerResolver,
  branch: string,
  label: string,
): Promise<string> {
  let resolved: unknown;
  try {
    resolved = await resolver.resolveBranch(branch);
  } catch (error) {
    return fail('REF_RESOLUTION_FAILED', `${label}: ${errorMessage(error)}`);
  }
  if (typeof resolved !== 'string' || !FULL_COMMIT.test(resolved))
    fail('REF_INVALID', `${label} did not resolve to a full commit SHA`);
  return commit(resolved, label);
}

async function readPinned(
  resolver: PromotionProducerResolver,
  revision: string,
  path: string,
  code: PromotionProducerErrorCode,
  label: string,
): Promise<Uint8Array> {
  try {
    return bytes(await resolver.readBlob(revision, path), label);
  } catch (error) {
    if (error instanceof PromotionProducerError) throw error;
    return fail(code, `${label} is unavailable at ${revision}:${path}`);
  }
}

/**
 * Derive, validate, build and sign one promotion-report envelope from pinned
 * candidate inputs. Throws `PromotionProducerError` on every failure; no
 * partial, empty or fabricated report is ever returned.
 */
export async function producePromotionReportEnvelope(
  options: PromotionProducerOptions,
): Promise<PromotionReportEnvelope> {
  checkForbiddenOptions(options);

  const target = normalizeTarget(options.target);
  const intendedUse = parseIntendedUse(options.intendedUse);
  if (!options.resolver || options.resolver.repository !== target.repository)
    fail(
      'TARGET_MISMATCH',
      'resolver is not bound to the report target repository',
    );
  if (!options.clock || typeof options.clock.nowMs !== 'function')
    fail('INVALID_OPTIONS', 'clock is required');
  const nowMs = options.clock.nowMs();
  if (!Number.isFinite(nowMs))
    fail('INVALID_OPTIONS', 'clock returned a non-finite time');
  const createdAtIso = iso(options.createdAtIso, 'createdAtIso');
  const expiresAtIso = iso(options.expiresAtIso, 'expiresAtIso');
  validateDuration(createdAtIso, expiresAtIso, nowMs);

  if (
    !options.validator ||
    typeof options.validator.validate !== 'function' ||
    typeof options.validator.version !== 'string' ||
    options.validator.version.trim().length === 0 ||
    !isSha256Hex(options.validator.digest)
  )
    fail('INVALID_OPTIONS', 'validator adapter is unavailable');
  if (
    !options.reviewEngine ||
    typeof options.reviewEngine.review !== 'function' ||
    typeof options.reviewEngine.version !== 'string' ||
    options.reviewEngine.version.trim().length === 0 ||
    !isSha256Hex(options.reviewEngine.digest)
  )
    fail('INVALID_OPTIONS', 'review engine adapter is unavailable');
  const signer = options.signer;
  if (
    !signer ||
    typeof signer.signerId !== 'string' ||
    signer.signerId.trim().length === 0 ||
    typeof signer.privateKeyPem !== 'string' ||
    signer.privateKeyPem.trim().length === 0
  )
    fail(
      'SIGNER_UNAVAILABLE',
      'dedicated Ed25519 producer signer is unavailable',
    );

  // Resolve protected refs independently, before any candidate bytes are read.
  const candidateRevision = await resolveRef(
    options.resolver,
    target.candidateBranch,
    'candidate branch',
  );
  const baseRevision = await resolveRef(
    options.resolver,
    target.baseBranch,
    'base branch',
  );
  if (candidateRevision === baseRevision)
    fail('REF_INVALID', 'candidate and base revisions must differ');

  if (
    !Array.isArray(options.candidateInputs) ||
    options.candidateInputs.length === 0
  )
    fail('MISSING_INPUT', 'candidate inputs are empty');

  const seenPaths = new Set<string>();
  const computed: PromotionInput[] = [];
  const computedFiles = new Map<string, PromotionCandidateFile>();
  for (let index = 0; index < options.candidateInputs.length; index++) {
    const input = options.candidateInputs[index];
    if (input === null || typeof input !== 'object')
      fail('INVALID_OPTIONS', `candidate input ${index} is malformed`);
    const path = repositoryPath(input.path, `candidateInputs[${index}].path`);
    const inputKind = kind(input.kind, `candidateInputs[${index}].kind`);
    const expected = sha256(input.sha256, `candidateInputs[${index}].sha256`);
    if (seenPaths.has(path))
      fail('DUPLICATE_INPUT', `duplicate candidate input path: ${path}`);
    seenPaths.add(path);
    const inputBytes = await readPinned(
      options.resolver,
      candidateRevision,
      path,
      inputKind === 'bundle' ? 'BUILD_IDENTITY_UNAVAILABLE' : 'MISSING_INPUT',
      'candidate input',
    );
    const actual = sha256Hex(inputBytes);
    if (actual !== expected)
      fail(
        'CANDIDATE_INPUT_MISMATCH',
        `candidate bytes do not match the pinned digest for ${path}`,
        [expected, actual],
      );
    const entry: PromotionInput = { path, kind: inputKind, sha256: actual };
    computed.push(entry);
    computedFiles.set(path, {
      path,
      kind: inputKind,
      sha256: actual,
      bytes: inputBytes,
    });
  }
  computed.sort(comparePaths);

  const metadataPath = repositoryPath(options.metadataPath, 'metadataPath');
  const metadataFile = computedFiles.get(metadataPath);
  if (!metadataFile || metadataFile.kind !== 'compiled-metadata')
    fail(
      'MISSING_INPUT',
      'metadataPath must name one compiled-metadata candidate input',
    );

  if (!options.bundle || typeof options.bundle !== 'object')
    fail('BUILD_IDENTITY_UNAVAILABLE', 'bundle request is missing');
  const bundlePath = repositoryPath(options.bundle.path, 'bundle.path');
  const bundleFile = computedFiles.get(bundlePath);
  if (!bundleFile || bundleFile.kind !== 'bundle')
    fail(
      'BUILD_IDENTITY_UNAVAILABLE',
      'bundlePath must name one bundle candidate input',
    );
  if (
    typeof options.bundle.version !== 'string' ||
    options.bundle.version.trim().length === 0 ||
    !options.bundle.version.isWellFormed()
  )
    fail('BUILD_IDENTITY_UNAVAILABLE', 'bundle version is unavailable');

  const promptPolicy = oneKind(computed, 'prompt', 'prompt policy');
  const schemaPolicy = oneKind(computed, 'schema', 'schema policy');
  const modelConfig = oneKind(computed, 'model-config', 'model config');
  const enforcementPolicy = oneKind(computed, 'policy', 'enforcement policy');

  const closurePaths = normalizeClosurePaths(options.sourceClosure);
  const sourceInputs = computed.filter((input) => input.kind === 'source');
  if (sourceInputs.length === 0)
    fail('SOURCE_CLOSURE_INCOMPLETE', 'candidate source closure is empty');
  const sourcePaths = new Set(sourceInputs.map((input) => input.path));
  if (
    closurePaths.length !== sourcePaths.size ||
    closurePaths.some((path) => !sourcePaths.has(path))
  )
    fail(
      'SOURCE_CLOSURE_INCOMPLETE',
      'source closure paths do not exactly match candidate source inputs',
    );
  const sourceClosureFingerprint =
    promotionRelevantInputFingerprint(sourceInputs);
  const expectedClosureFingerprint = sha256(
    options.sourceClosure.fingerprint,
    'sourceClosure.fingerprint',
  );
  if (sourceClosureFingerprint !== expectedClosureFingerprint)
    fail(
      'SOURCE_CLOSURE_MISMATCH',
      'source closure fingerprint does not match pinned source bytes',
    );

  const relevantInputFingerprint = promotionRelevantInputFingerprint(computed);
  if (options.expectedRelevantInputFingerprint !== undefined) {
    const expected = sha256(
      options.expectedRelevantInputFingerprint,
      'expectedRelevantInputFingerprint',
    );
    if (expected !== relevantInputFingerprint)
      fail(
        'STALE_FINGERPRINT',
        'relevant-input fingerprint does not match the expected binding',
      );
  }

  if (!options.targetBinding || typeof options.targetBinding !== 'object')
    fail('TARGET_BINDING_UNAVAILABLE', 'target binding request is missing');
  const targetBindingPath = repositoryPath(
    options.targetBinding.path,
    'targetBinding.path',
  );
  const expectedTargetFingerprint = sha256(
    options.targetBinding.sha256,
    'targetBinding.sha256',
  );
  const targetBindingBytes = await readPinned(
    options.resolver,
    candidateRevision,
    targetBindingPath,
    'TARGET_BINDING_UNAVAILABLE',
    'target binding',
  );
  const targetFingerprint = sha256Hex(targetBindingBytes);
  if (targetFingerprint !== expectedTargetFingerprint)
    fail(
      'TARGET_BINDING_MISMATCH',
      'target binding bytes do not match the expected fingerprint',
    );

  const targetBindingFile: PromotionCandidateFile = {
    path: targetBindingPath,
    kind: 'compiled-metadata',
    sha256: targetFingerprint,
    bytes: targetBindingBytes,
  };
  const metadataFileWithVersion: PromotionCandidateFile & {
    version: string;
  } = { ...bundleFile, version: options.bundle.version };

  let validationResult: PromotionValidationResult;
  try {
    validationResult = validateValidatorResult(
      await options.validator.validate({
        target,
        candidateRevision,
        baseRevision,
        relevantInputs: computed,
        metadata: metadataFile,
        bundle: metadataFileWithVersion,
        targetBinding: targetBindingFile,
      }),
      options.validator,
    );
  } catch (error) {
    if (error instanceof PromotionProducerError) throw error;
    return fail(
      'VALIDATION_FAILED',
      `candidate validation failed: ${errorMessage(error)}`,
    );
  }

  const metadata: PromotionMetadataIdentity = {
    path: metadataFile.path,
    sha256: metadataFile.sha256,
  };
  const bundle: PromotionBundleIdentity = {
    version: options.bundle.version,
    sha256: bundleFile.sha256,
  };
  const sourceClosure: PromotionSourceClosure = {
    revision: candidateRevision,
    fingerprint: sourceClosureFingerprint,
    completeness: 'unverified',
  };

  let review: PromotionReviewEngineResult;
  try {
    review = validateReviewResult(
      await options.reviewEngine.review({
        target,
        candidateRevision,
        baseRevision,
        relevantInputs: computed,
        metadata,
        bundle,
        targetFingerprint,
        sourceClosure,
        validation: validationResult,
        promptPolicyDigest: promptPolicy.sha256,
        schemaPolicyDigest: schemaPolicy.sha256,
        modelConfigDigest: modelConfig.sha256,
        enforcementPolicyDigest: enforcementPolicy.sha256,
      }),
      options.reviewEngine,
      intendedUse,
    );
  } catch (error) {
    if (error instanceof PromotionProducerError) throw error;
    if (ompBlocked(error)) ompError();
    return fail(
      'REVIEW_FAILED',
      `review engine failed: ${errorMessage(error)}`,
    );
  }

  const engine: PromotionEngineIdentity = {
    version: options.reviewEngine.version,
    digest: options.reviewEngine.digest,
  };

  let report: PromotionReport;
  try {
    report = buildPromotionReport({
      target,
      candidateRevision,
      baseRevision,
      intendedUse,
      reviewProvider: review.provider,
      relevantInputs: computed,
      metadata,
      bundle,
      targetFingerprint,
      sourceClosure,
      validation: validationResult,
      evidenceDigest: review.evidenceDigest,
      engine,
      promptPolicyDigest: promptPolicy.sha256,
      schemaPolicyDigest: schemaPolicy.sha256,
      modelConfigDigest: modelConfig.sha256,
      enforcementPolicyDigest: enforcementPolicy.sha256,
      research: review.research,
      createdAtIso,
      expiresAtIso,
      status: 'current',
    });
  } catch (error) {
    return fail(
      'REPORT_BUILD_FAILED',
      `promotion report build failed: ${errorMessage(error)}`,
    );
  }

  if (options.expectedReviewedRelevantInputFingerprint !== undefined) {
    const expected = sha256(
      options.expectedReviewedRelevantInputFingerprint,
      'expectedReviewedRelevantInputFingerprint',
    );
    if (expected !== report.reviewedRelevantInputFingerprint)
      fail(
        'STALE_FINGERPRINT',
        'reviewed relevant-input fingerprint does not match the expected binding',
      );
  }

  let envelope: PromotionReportEnvelope;
  try {
    envelope = signPromotionReport({
      report,
      signerId: signer.signerId,
      privateKeyPem: signer.privateKeyPem,
    });
  } catch (error) {
    return fail(
      'SIGNER_UNAVAILABLE',
      `producer signer failed: ${errorMessage(error)}`,
    );
  }

  // A protected ref must not move while the report is being produced. Recheck
  // after signing and discard the envelope rather than publish stale state.
  const finalCandidate = await resolveRef(
    options.resolver,
    target.candidateBranch,
    'candidate branch',
  );
  const finalBase = await resolveRef(
    options.resolver,
    target.baseBranch,
    'base branch',
  );
  if (finalCandidate !== candidateRevision || finalBase !== baseRevision)
    fail('REF_MOVED', 'protected refs moved before report completion');

  return envelope;
}
