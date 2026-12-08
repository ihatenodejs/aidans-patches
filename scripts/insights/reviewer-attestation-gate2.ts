import {
  assertArray,
  assertCanonicalTime,
  assertDigest,
  assertExactObject,
  assertIdentifier,
  assertRevision,
  assertStringList,
  findReviewerEnrollment,
  reviewerEnrollmentState,
  reviewerScopeCovers,
  validateReviewerTrustPolicy,
} from './reviewer-attestation-trust';
import type {
  ReviewerAttestationVerdict,
  ReviewerTrustPolicy,
} from './reviewer-attestation-trust';
import { validateReviewerAttestationPayload } from './reviewer-attestation-issuer';
import type { ReviewerAttestationPayload } from './reviewer-attestation-issuer';

/** Service identity and credential enrollment used to authenticate run records. */
export interface Gate2ServiceRecord {
  kind: 'insights-review-service';
  version: 1;
  serviceId: string;
  credentialId: string;
  notBefore: string;
  notAfter: string;
  revokedAt: string | null;
}

/** Task/dataset authorization for one enrolled reviewer identity. */
export interface Gate2AuthorizationRecord {
  kind: 'insights-reviewer-authorization';
  version: 1;
  authorizationId: string;
  serviceId: string;
  reviewer: Gate2ReviewerIdentity;
  datasetRevision: string;
  taskKeys: string[];
  notBefore: string;
  notAfter: string;
  revokedAt: string | null;
}

export interface Gate2ReviewerIdentity {
  principal: string;
  credentialId: string;
  keyId: string;
}

export interface Gate2AuthorIdentity {
  principal: string;
  credentialId: string;
}

/** Service-authenticated invocation and the exact bytes it mediated. */
export interface Gate2RunRecord {
  kind: 'insights-reviewer-run';
  version: 1;
  runId: string;
  invocationId: string;
  authorizationId: string;
  serviceId: string;
  serviceCredentialId: string;
  startedAt: string;
  authenticatedAt: string;
  completedAt: string;
  status: 'completed' | 'failed' | 'cancelled';
  reviewer: Gate2ReviewerIdentity;
  author: Gate2AuthorIdentity;
  datasetRevision: string;
  taskKey: string;
  recordId: string;
  scopeFingerprint: string;
  packetSha256: string;
  proposalSha256: string;
  evidenceIds: string[];
  modelId: string;
  configSha256: string;
  promptPolicySha256: string;
  schemaPolicySha256: string;
  toolPolicySha256: string;
  providerId: string;
  verdict: ReviewerAttestationVerdict;
}

/**
 * Trusted snapshot assembled by the service/controller. It must be read from
 * the service's authenticated records, never from a statement, proposal or
 * dataset document. Gate 2 performs no network or provider calls.
 */
export interface Gate2Records {
  kind: 'insights-reviewer-gate2-records';
  version: 1;
  trustPolicy: ReviewerTrustPolicy;
  services: Gate2ServiceRecord[];
  authorizations: Gate2AuthorizationRecord[];
  runs: Gate2RunRecord[];
}

export interface Gate2Expectation {
  datasetRevision: string;
  now: string;
}

export interface Gate2Outcome {
  status: 'authorized' | 'deferred';
  reasons: string[];
  authorizationId: string | null;
  runId: string | null;
  reviewerPrincipal: string | null;
  authorPrincipal: string | null;
}

const SERVICE_KEYS = [
  'kind',
  'version',
  'serviceId',
  'credentialId',
  'notBefore',
  'notAfter',
  'revokedAt',
] as const;
const REVIEWER_KEYS = ['principal', 'credentialId', 'keyId'] as const;
const AUTHOR_KEYS = ['principal', 'credentialId'] as const;
const AUTHORIZATION_KEYS = [
  'kind',
  'version',
  'authorizationId',
  'serviceId',
  'reviewer',
  'datasetRevision',
  'taskKeys',
  'notBefore',
  'notAfter',
  'revokedAt',
] as const;
const RUN_KEYS = [
  'kind',
  'version',
  'runId',
  'invocationId',
  'authorizationId',
  'serviceId',
  'serviceCredentialId',
  'startedAt',
  'authenticatedAt',
  'completedAt',
  'status',
  'reviewer',
  'author',
  'datasetRevision',
  'taskKey',
  'recordId',
  'scopeFingerprint',
  'packetSha256',
  'proposalSha256',
  'evidenceIds',
  'modelId',
  'configSha256',
  'promptPolicySha256',
  'schemaPolicySha256',
  'toolPolicySha256',
  'providerId',
  'verdict',
] as const;
const RECORDS_KEYS = [
  'kind',
  'version',
  'trustPolicy',
  'services',
  'authorizations',
  'runs',
] as const;
const EXPECTATION_KEYS = ['datasetRevision', 'now'] as const;
const RUN_CONFIG_DIGEST_KEYS = [
  'configSha256',
  'promptPolicySha256',
  'schemaPolicySha256',
  'toolPolicySha256',
] as const;

function reviewerIdentity(value: unknown): Gate2ReviewerIdentity {
  const identity = assertExactObject(
    value,
    REVIEWER_KEYS,
    'gate 2 reviewer identity',
  );
  assertIdentifier(identity.principal, 'reviewer principal');
  assertIdentifier(identity.credentialId, 'reviewer credentialId');
  assertIdentifier(identity.keyId, 'reviewer keyId');
  return {
    principal: identity.principal,
    credentialId: identity.credentialId,
    keyId: identity.keyId,
  };
}

function authorIdentity(value: unknown): Gate2AuthorIdentity {
  const identity = assertExactObject(
    value,
    AUTHOR_KEYS,
    'gate 2 author identity',
  );
  assertIdentifier(identity.principal, 'author principal');
  assertIdentifier(identity.credentialId, 'author credentialId');
  return {
    principal: identity.principal,
    credentialId: identity.credentialId,
  };
}

function serviceRecord(value: unknown): Gate2ServiceRecord {
  const service = assertExactObject(
    value,
    SERVICE_KEYS,
    'gate 2 service record',
  );
  if (service.kind !== 'insights-review-service' || service.version !== 1)
    throw new Error('Invalid gate 2 service record');
  assertIdentifier(service.serviceId, 'serviceId');
  assertIdentifier(service.credentialId, 'service credentialId');
  const notBefore = assertCanonicalTime(service.notBefore, 'notBefore');
  const notAfter = assertCanonicalTime(service.notAfter, 'notAfter');
  if (notAfter <= notBefore) throw new Error('Invalid gate 2 service interval');
  if (service.revokedAt !== null)
    assertCanonicalTime(service.revokedAt, 'revokedAt');
  return {
    kind: 'insights-review-service',
    version: 1,
    serviceId: service.serviceId,
    credentialId: service.credentialId,
    notBefore: service.notBefore as string,
    notAfter: service.notAfter as string,
    revokedAt: service.revokedAt as string | null,
  };
}

function authorizationRecord(value: unknown): Gate2AuthorizationRecord {
  const authorization = assertExactObject(
    value,
    AUTHORIZATION_KEYS,
    'gate 2 authorization record',
  );
  if (
    authorization.kind !== 'insights-reviewer-authorization' ||
    authorization.version !== 1
  )
    throw new Error('Invalid gate 2 authorization record');
  assertIdentifier(authorization.authorizationId, 'authorizationId');
  assertIdentifier(authorization.serviceId, 'serviceId');
  assertRevision(authorization.datasetRevision, 'datasetRevision');
  const taskKeys = assertStringList(
    authorization.taskKeys,
    'authorization taskKeys',
    assertIdentifier,
  );
  const notBefore = assertCanonicalTime(authorization.notBefore, 'notBefore');
  const notAfter = assertCanonicalTime(authorization.notAfter, 'notAfter');
  if (notAfter <= notBefore)
    throw new Error('Invalid gate 2 authorization interval');
  if (authorization.revokedAt !== null)
    assertCanonicalTime(authorization.revokedAt, 'revokedAt');
  return {
    kind: 'insights-reviewer-authorization',
    version: 1,
    authorizationId: authorization.authorizationId,
    serviceId: authorization.serviceId,
    reviewer: reviewerIdentity(authorization.reviewer),
    datasetRevision: authorization.datasetRevision,
    taskKeys,
    notBefore: authorization.notBefore as string,
    notAfter: authorization.notAfter as string,
    revokedAt: authorization.revokedAt as string | null,
  };
}

function runRecord(value: unknown): Gate2RunRecord {
  const run = assertExactObject(value, RUN_KEYS, 'gate 2 run record');
  if (run.kind !== 'insights-reviewer-run' || run.version !== 1)
    throw new Error('Invalid gate 2 run record');
  assertIdentifier(run.runId, 'runId');
  assertIdentifier(run.invocationId, 'invocationId');
  assertIdentifier(run.authorizationId, 'authorizationId');
  assertIdentifier(run.serviceId, 'serviceId');
  assertIdentifier(run.serviceCredentialId, 'serviceCredentialId');
  const startedAt = assertCanonicalTime(run.startedAt, 'startedAt');
  const authenticatedAt = assertCanonicalTime(
    run.authenticatedAt,
    'authenticatedAt',
  );
  const completedAt = assertCanonicalTime(run.completedAt, 'completedAt');
  if (startedAt > authenticatedAt || authenticatedAt > completedAt)
    throw new Error('Invalid gate 2 run timestamps');
  if (
    run.status !== 'completed' &&
    run.status !== 'failed' &&
    run.status !== 'cancelled'
  )
    throw new Error('Invalid gate 2 run status');
  assertRevision(run.datasetRevision, 'datasetRevision');
  assertIdentifier(run.taskKey, 'taskKey');
  assertIdentifier(run.recordId, 'recordId');
  assertDigest(run.scopeFingerprint, 'scopeFingerprint');
  assertDigest(run.packetSha256, 'packetSha256');
  assertDigest(run.proposalSha256, 'proposalSha256');
  const evidenceIds = assertStringList(
    run.evidenceIds,
    'evidenceIds',
    assertIdentifier,
  );
  assertIdentifier(run.modelId, 'modelId');
  assertIdentifier(run.providerId, 'providerId');
  for (const key of RUN_CONFIG_DIGEST_KEYS) assertDigest(run[key], key);
  if (
    run.verdict !== 'accept' &&
    run.verdict !== 'reject' &&
    run.verdict !== 'defer'
  )
    throw new Error('Invalid gate 2 run verdict');
  return {
    kind: 'insights-reviewer-run',
    version: 1,
    runId: run.runId,
    invocationId: run.invocationId,
    authorizationId: run.authorizationId,
    serviceId: run.serviceId,
    serviceCredentialId: run.serviceCredentialId,
    startedAt: run.startedAt as string,
    authenticatedAt: run.authenticatedAt as string,
    completedAt: run.completedAt as string,
    status: run.status as Gate2RunRecord['status'],
    reviewer: reviewerIdentity(run.reviewer),
    author: authorIdentity(run.author),
    datasetRevision: run.datasetRevision,
    taskKey: run.taskKey,
    recordId: run.recordId,
    scopeFingerprint: run.scopeFingerprint,
    packetSha256: run.packetSha256,
    proposalSha256: run.proposalSha256,
    evidenceIds,
    modelId: run.modelId,
    configSha256: run.configSha256 as string,
    promptPolicySha256: run.promptPolicySha256 as string,
    schemaPolicySha256: run.schemaPolicySha256 as string,
    toolPolicySha256: run.toolPolicySha256 as string,
    providerId: run.providerId,
    verdict: run.verdict as ReviewerAttestationVerdict,
  };
}

/** Validate the trusted record snapshot without using any statement field. */
export function validateGate2Records(input: unknown): Gate2Records {
  const records = assertExactObject(input, RECORDS_KEYS, 'gate 2 records');
  if (
    records.kind !== 'insights-reviewer-gate2-records' ||
    records.version !== 1
  )
    throw new Error('Invalid gate 2 records kind or version');
  const trustPolicy = validateReviewerTrustPolicy(records.trustPolicy);
  const services = assertArray(
    records.services,
    'gate 2 services',
    0,
    1024,
  ).map(serviceRecord);
  const authorizations = assertArray(
    records.authorizations,
    'gate 2 authorizations',
    0,
    1024,
  ).map(authorizationRecord);
  const runs = assertArray(records.runs, 'gate 2 runs', 0, 1024).map(runRecord);
  const serviceIds = new Set<string>();
  for (const service of services) {
    if (serviceIds.has(service.serviceId))
      throw new Error('Duplicate gate 2 serviceId');
    serviceIds.add(service.serviceId);
  }
  const authorizationIds = new Set<string>();
  for (const authorization of authorizations) {
    if (authorizationIds.has(authorization.authorizationId))
      throw new Error('Duplicate gate 2 authorizationId');
    authorizationIds.add(authorization.authorizationId);
  }
  const runIds = new Set<string>();
  const invocationIds = new Set<string>();
  for (const run of runs) {
    if (runIds.has(run.runId)) throw new Error('Duplicate gate 2 runId');
    runIds.add(run.runId);
    if (invocationIds.has(run.invocationId))
      throw new Error('Duplicate gate 2 invocationId');
    invocationIds.add(run.invocationId);
  }
  return {
    kind: 'insights-reviewer-gate2-records',
    version: 1,
    trustPolicy,
    services,
    authorizations,
    runs,
  };
}

function expectation(input: unknown): Gate2Expectation {
  const value = assertExactObject(
    input,
    EXPECTATION_KEYS,
    'gate 2 expectation',
  );
  assertRevision(value.datasetRevision, 'datasetRevision');
  assertCanonicalTime(value.now, 'now');
  return {
    datasetRevision: value.datasetRevision,
    now: value.now as string,
  };
}

function deferred(
  reason: string,
  run: Gate2RunRecord | null = null,
  authorization: Gate2AuthorizationRecord | null = null,
): Gate2Outcome {
  return {
    status: 'deferred',
    reasons: [reason],
    authorizationId: authorization?.authorizationId ?? null,
    runId: run?.runId ?? null,
    reviewerPrincipal: run?.reviewer.principal ?? null,
    authorPrincipal: run?.author.principal ?? null,
  };
}

/**
 * Gate 2 authorization over trusted service records. The supplied payload must
 * already have passed the v1 signature verifier; this function never treats the
 * signed payload as proof of identity, independence, scope or execution.
 * Missing, malformed, revoked, ambiguous or mismatched evidence defers.
 */
export function authorizeReviewerDecision(
  statementInput: ReviewerAttestationPayload,
  recordsInput: Gate2Records,
  expectationInput: Gate2Expectation,
): Gate2Outcome {
  let statement: ReviewerAttestationPayload;
  let records: Gate2Records;
  let expected: Gate2Expectation;
  try {
    expected = expectation(expectationInput);
    statement = validateReviewerAttestationPayload(statementInput);
    records = validateGate2Records(recordsInput);
  } catch (error) {
    return deferred(
      `Gate 2 input is unverifiable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const now = Date.parse(expected.now);
  const issuedAt = Date.parse(statement.issuedAt);
  const expiresAt = Date.parse(statement.expiresAt);
  if (statement.verdict !== 'accept')
    return deferred('Reviewer verdict is not accepted');
  if (issuedAt > now || expiresAt <= now)
    return deferred('Attestation is not currently valid');

  const matches = records.runs.filter(
    (run) =>
      run.datasetRevision === expected.datasetRevision &&
      run.taskKey === statement.taskKey &&
      run.recordId === statement.recordId &&
      run.scopeFingerprint === statement.scopeFingerprint &&
      run.packetSha256 === statement.packetSha256 &&
      run.proposalSha256 === statement.proposalSha256 &&
      run.modelId === statement.modelId &&
      run.configSha256 === statement.configSha256 &&
      run.promptPolicySha256 === statement.promptPolicySha256 &&
      run.schemaPolicySha256 === statement.schemaPolicySha256 &&
      run.toolPolicySha256 === statement.toolPolicySha256 &&
      run.providerId === statement.providerId &&
      run.verdict === statement.verdict &&
      run.reviewer.principal === statement.principal &&
      run.reviewer.keyId === statement.keyId &&
      run.evidenceIds.length === statement.evidenceIds.length &&
      run.evidenceIds.every(
        (evidenceId, index) => evidenceId === statement.evidenceIds[index],
      ),
  );
  if (matches.length === 0)
    return deferred(
      'No authenticated Gate 2 run record matches the attestation',
    );
  if (matches.length > 1)
    return deferred('Multiple Gate 2 run records match the attestation');
  const run = matches[0]!;
  if (run.status !== 'completed')
    return deferred('Gate 2 run did not complete', run);

  const authenticatedAt = Date.parse(run.authenticatedAt);
  const completedAt = Date.parse(run.completedAt);
  if (completedAt > now)
    return deferred('Gate 2 run is not complete at verification time', run);
  if (issuedAt < completedAt)
    return deferred('Attestation predates the authenticated run', run);

  const authorization = records.authorizations.find(
    (candidate) => candidate.authorizationId === run.authorizationId,
  );
  if (!authorization)
    return deferred('Gate 2 authorization record is missing', run);
  if (authorization.serviceId !== run.serviceId)
    return deferred(
      'Authorization service does not match the run',
      run,
      authorization,
    );
  if (authorization.revokedAt !== null)
    return deferred('Reviewer authorization is revoked', run, authorization);
  if (authorization.datasetRevision !== expected.datasetRevision)
    return deferred('Authorization dataset scope mismatch', run, authorization);
  if (!authorization.taskKeys.includes(run.taskKey))
    return deferred('Authorization task scope mismatch', run, authorization);
  if (
    authorization.reviewer.principal !== run.reviewer.principal ||
    authorization.reviewer.credentialId !== run.reviewer.credentialId ||
    authorization.reviewer.keyId !== run.reviewer.keyId
  )
    return deferred(
      'Authorization reviewer identity mismatch',
      run,
      authorization,
    );
  if (
    authenticatedAt < Date.parse(authorization.notBefore) ||
    completedAt >= Date.parse(authorization.notAfter)
  )
    return deferred(
      'Run is outside the authorization validity',
      run,
      authorization,
    );

  const service = records.services.find(
    (candidate) => candidate.serviceId === run.serviceId,
  );
  if (!service)
    return deferred('Gate 2 service record is missing', run, authorization);
  if (service.revokedAt !== null)
    return deferred('Service credential is revoked', run, authorization);
  if (run.serviceCredentialId !== service.credentialId)
    return deferred(
      'Run service credential does not match the service record',
      run,
      authorization,
    );
  if (
    authenticatedAt < Date.parse(service.notBefore) ||
    completedAt >= Date.parse(service.notAfter)
  )
    return deferred(
      'Run is outside the service credential validity',
      run,
      authorization,
    );

  const enrollment = findReviewerEnrollment(
    records.trustPolicy,
    run.reviewer.principal,
    run.reviewer.keyId,
  );
  if (!enrollment)
    return deferred('Reviewer key is not enrolled', run, authorization);
  if (enrollment.credentialId !== run.reviewer.credentialId)
    return deferred(
      'Reviewer credential is not the enrolled credential',
      run,
      authorization,
    );
  const enrollmentState = reviewerEnrollmentState(enrollment, expected.now);
  if (enrollmentState !== 'active')
    return deferred(
      `Reviewer enrollment is ${enrollmentState}`,
      run,
      authorization,
    );
  if (!reviewerScopeCovers(enrollment, expected.datasetRevision, run.taskKey))
    return deferred(
      'Reviewer enrollment does not cover the dataset/task scope',
      run,
      authorization,
    );
  if (
    authenticatedAt < Date.parse(enrollment.notBefore) ||
    completedAt >= Date.parse(enrollment.notAfter)
  )
    return deferred(
      'Run is outside the reviewer enrollment validity',
      run,
      authorization,
    );
  if (
    issuedAt < Date.parse(enrollment.notBefore) ||
    expiresAt > Date.parse(enrollment.notAfter)
  )
    return deferred(
      'Attestation is outside the reviewer enrollment validity',
      run,
      authorization,
    );

  if (run.reviewer.credentialId === run.serviceCredentialId)
    return deferred(
      'Reviewer credential is the service credential',
      run,
      authorization,
    );
  if (run.author.principal === run.reviewer.principal)
    return deferred(
      'Author and reviewer principals are the same',
      run,
      authorization,
    );
  if (run.author.credentialId === run.reviewer.credentialId)
    return deferred(
      'Author and reviewer credentials are the same',
      run,
      authorization,
    );
  if (run.author.credentialId === run.serviceCredentialId)
    return deferred(
      'Author credential is the service credential',
      run,
      authorization,
    );
  if (
    records.trustPolicy.enrollments.some(
      (candidate) =>
        (candidate.principal === run.author.principal ||
          candidate.credentialId === run.author.credentialId) &&
        reviewerScopeCovers(candidate, expected.datasetRevision, run.taskKey),
    )
  )
    return deferred(
      'Author identity also holds reviewer authority for this scope',
      run,
      authorization,
    );

  return {
    status: 'authorized',
    reasons: [],
    authorizationId: authorization.authorizationId,
    runId: run.runId,
    reviewerPrincipal: run.reviewer.principal,
    authorPrincipal: run.author.principal,
  };
}
