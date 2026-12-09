import { createPublicKey } from 'node:crypto';

/** Roles and dispositions are closed sets; unknown values fail closed. */
export type ReviewerRole = 'reviewer';
export type ReviewerAttestationVerdict = 'accept' | 'reject' | 'defer';
export type ReviewerEnrollmentState =
  'active' | 'revoked' | 'expired' | 'not-yet-valid';

/** Exact dataset revision and task keys a reviewer key may decide. */
export interface ReviewerScopeGrant {
  datasetRevision: string;
  taskKeys: string[];
}

export interface ReviewerRotation {
  rotatedAt: string;
  previousKeyId: string;
  approver: string;
}

export interface ReviewerRevocation {
  revokedAt: string;
  reason: string;
  approver: string;
}

/**
 * Operator-controlled enrollment record. The private key never appears here;
 * only the public key, scoped role and append-only rotation/revocation history
 * are represented. A non-null `revocation` invalidates the key immediately.
 */
export interface ReviewerEnrollment {
  kind: 'insights-reviewer-enrollment';
  version: 1;
  principal: string;
  credentialId: string;
  keyId: string;
  role: ReviewerRole;
  publicKeyPem: string;
  allowedModelIds: string[];
  allowedConfigSha256: string[];
  scopes: ReviewerScopeGrant[];
  notBefore: string;
  notAfter: string;
  approvedAt: string;
  approver: string;
  rotation: ReviewerRotation | null;
  revocation: ReviewerRevocation | null;
}

export interface ReviewerTrustPolicy {
  kind: 'insights-reviewer-trust-policy';
  version: 1;
  enrollments: ReviewerEnrollment[];
}

export interface ReviewerRevocationRequest {
  principal: string;
  keyId: string;
  revokedAt: string;
  reason: string;
  approver: string;
}

export interface ReviewerRotationRequest {
  enrollment: ReviewerEnrollment;
  at: string;
}

const ENROLLMENT_KEYS = [
  'kind',
  'version',
  'principal',
  'credentialId',
  'keyId',
  'role',
  'publicKeyPem',
  'allowedModelIds',
  'allowedConfigSha256',
  'scopes',
  'notBefore',
  'notAfter',
  'approvedAt',
  'approver',
  'rotation',
  'revocation',
] as const;
const POLICY_KEYS = ['kind', 'version', 'enrollments'] as const;
const SCOPE_KEYS = ['datasetRevision', 'taskKeys'] as const;
const ROTATION_KEYS = ['rotatedAt', 'previousKeyId', 'approver'] as const;
const REVOCATION_KEYS = ['revokedAt', 'reason', 'approver'] as const;
const REVOCATION_REQUEST_KEYS = [
  'principal',
  'keyId',
  'revokedAt',
  'reason',
  'approver',
] as const;
const ROTATION_REQUEST_KEYS = ['enrollment', 'at'] as const;
const PUBLIC_KEY_PEM =
  /^-----BEGIN PUBLIC KEY-----\n(?:[A-Za-z0-9+/]{64}\n)*[A-Za-z0-9+/]{1,64}={0,2}\n-----END PUBLIC KEY-----\n?(?![\s\S])/;
const REVISION = /^[0-9a-f]{40}(?![\s\S])/;
const DIGEST = /^[0-9a-f]{64}(?![\s\S])/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z(?![\s\S])/;
const IDENTIFIER_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

function plainObject(value: unknown, name: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw new Error(`${name} must be a plain object`);
  return value as Record<string, unknown>;
}

/**
 * Snapshot exactly the expected enumerable data properties. Accessors,
 * symbols, extra keys and custom prototypes fail closed before any use.
 */
export function assertExactObject(
  value: unknown,
  keys: readonly string[],
  name: string,
): Record<string, unknown> {
  const object = plainObject(value, name);
  const own = Reflect.ownKeys(object);
  if (
    own.length !== keys.length ||
    own.some((key) => typeof key !== 'string' || !keys.includes(key))
  )
    throw new Error(`${name} has unexpected or missing keys`);
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
      throw new Error(`${name} must contain enumerable data properties`);
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

/** Snapshot an array without trusting overridden methods or extra properties. */
export function assertArray(
  value: unknown,
  name: string,
  minimum = 1,
  maximum = 1024,
): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype)
    throw new Error(`Invalid ${name}`);
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length = lengthDescriptor?.value;
  if (
    !Number.isInteger(length) ||
    length < minimum ||
    length > maximum ||
    Reflect.ownKeys(value).length !== length + 1
  )
    throw new Error(`Invalid ${name}`);
  const snapshot: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
      throw new Error(`Invalid ${name}`);
    snapshot[index] = descriptor.value;
  }
  return snapshot;
}

export function assertStringList(
  value: unknown,
  name: string,
  validate: (item: unknown, name: string) => void,
  sorted = true,
): string[] {
  const items = assertArray(value, name);
  const seen = new Set<string>();
  let previous: string | undefined;
  for (const item of items) {
    validate(item, name);
    const text = item as string;
    if (
      seen.has(text) ||
      (sorted &&
        previous !== undefined &&
        Buffer.compare(Buffer.from(previous), Buffer.from(text)) >= 0)
    )
      throw new Error(`Invalid ${name} ordering or duplicate`);
    seen.add(text);
    previous = text;
  }
  return items as string[];
}

export function assertIdentifier(
  value: unknown,
  name: string,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > 256 ||
    !value.isWellFormed() ||
    IDENTIFIER_FORBIDDEN.test(value) ||
    !value.trim()
  )
    throw new Error(`Invalid ${name}`);
}

export function assertBoundedText(
  value: unknown,
  name: string,
  maximum = 1024,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > maximum ||
    !value.isWellFormed() ||
    !value.trim() ||
    IDENTIFIER_FORBIDDEN.test(value)
  )
    throw new Error(`Invalid ${name}`);
}

export function assertDigest(
  value: unknown,
  name: string,
): asserts value is string {
  if (typeof value !== 'string' || !DIGEST.test(value))
    throw new Error(`Invalid ${name}`);
}

export function assertRevision(
  value: unknown,
  name: string,
): asserts value is string {
  if (typeof value !== 'string' || !REVISION.test(value))
    throw new Error(`Invalid ${name}`);
}

export function assertCanonicalTime(value: unknown, name: string): number {
  if (typeof value !== 'string' || !TIME.test(value))
    throw new Error(`Invalid ${name}`);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Error(`Invalid ${name}`);
  const canonical = new Date(milliseconds).toISOString();
  if (value !== canonical && value !== canonical.replace('.000Z', 'Z'))
    throw new Error(`Invalid ${name}`);
  return milliseconds;
}

export function assertEd25519PublicKeyPem(
  value: unknown,
  name: string,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length > 256 ||
    !PUBLIC_KEY_PEM.test(value)
  )
    throw new Error(`Invalid ${name}`);
  const key = createPublicKey(value);
  if (
    key.type !== 'public' ||
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ type: 'spki', format: 'pem' }).trimEnd() !== value.trimEnd()
  )
    throw new Error(`Invalid Ed25519 public key`);
}

function validateScope(value: unknown, index: number): ReviewerScopeGrant {
  const label = `reviewer scope ${index}`;
  const scope = assertExactObject(value, SCOPE_KEYS, label);
  assertRevision(scope.datasetRevision, `${label} datasetRevision`);
  const taskKeys = assertStringList(
    scope.taskKeys,
    `${label} taskKeys`,
    assertIdentifier,
    true,
  );
  return { datasetRevision: scope.datasetRevision, taskKeys };
}

export function validateReviewerEnrollment(input: unknown): ReviewerEnrollment {
  const value = assertExactObject(
    input,
    ENROLLMENT_KEYS,
    'reviewer enrollment',
  );
  if (value.kind !== 'insights-reviewer-enrollment' || value.version !== 1)
    throw new Error('Invalid reviewer enrollment kind or version');
  assertIdentifier(value.principal, 'principal');
  assertIdentifier(value.credentialId, 'credentialId');
  assertIdentifier(value.keyId, 'keyId');
  if (value.role !== 'reviewer')
    throw new Error('Invalid reviewer enrollment role');
  assertEd25519PublicKeyPem(value.publicKeyPem, 'publicKeyPem');
  const allowedModelIds = assertStringList(
    value.allowedModelIds,
    'allowedModelIds',
    assertIdentifier,
  );
  const allowedConfigSha256 = assertStringList(
    value.allowedConfigSha256,
    'allowedConfigSha256',
    assertDigest,
  );
  const scopes = assertArray(value.scopes, 'scopes', 1, 64).map(
    (scope, index) => validateScope(scope, index),
  );
  const datasetRevisions = new Set<string>();
  for (const scope of scopes) {
    if (datasetRevisions.has(scope.datasetRevision))
      throw new Error('Duplicate reviewer dataset scope');
    datasetRevisions.add(scope.datasetRevision);
  }
  const notBefore = assertCanonicalTime(value.notBefore, 'notBefore');
  const notAfter = assertCanonicalTime(value.notAfter, 'notAfter');
  if (notAfter <= notBefore)
    throw new Error('Invalid reviewer enrollment interval');
  const approvedAt = assertCanonicalTime(value.approvedAt, 'approvedAt');
  assertIdentifier(value.approver, 'approver');
  if (value.approver === value.principal)
    throw new Error(
      'Reviewer enrollment approver must differ from the principal',
    );

  let rotation: ReviewerRotation | null = null;
  if (value.rotation !== null) {
    const record = assertExactObject(
      value.rotation,
      ROTATION_KEYS,
      'reviewer rotation',
    );
    const rotatedAt = assertCanonicalTime(record.rotatedAt, 'rotatedAt');
    assertIdentifier(record.previousKeyId, 'previousKeyId');
    assertIdentifier(record.approver, 'rotation approver');
    if (record.previousKeyId === value.keyId)
      throw new Error('Reviewer rotation must reference a different key');
    if (record.approver === value.principal)
      throw new Error('Rotation approver must differ from the principal');
    if (rotatedAt < approvedAt)
      throw new Error('Rotation cannot precede enrollment approval');
    rotation = {
      rotatedAt: record.rotatedAt as string,
      previousKeyId: record.previousKeyId,
      approver: record.approver as string,
    };
  }

  let revocation: ReviewerRevocation | null = null;
  if (value.revocation !== null) {
    const record = assertExactObject(
      value.revocation,
      REVOCATION_KEYS,
      'reviewer revocation',
    );
    const revokedAt = assertCanonicalTime(record.revokedAt, 'revokedAt');
    assertBoundedText(record.reason, 'revocation reason');
    assertIdentifier(record.approver, 'revocation approver');
    if (record.approver === value.principal)
      throw new Error('Revocation approver must differ from the principal');
    if (revokedAt < approvedAt)
      throw new Error('Revocation cannot precede enrollment approval');
    revocation = {
      revokedAt: record.revokedAt as string,
      reason: record.reason,
      approver: record.approver as string,
    };
  }

  return {
    kind: 'insights-reviewer-enrollment',
    version: 1,
    principal: value.principal,
    credentialId: value.credentialId,
    keyId: value.keyId,
    role: 'reviewer',
    publicKeyPem: value.publicKeyPem,
    allowedModelIds,
    allowedConfigSha256,
    scopes,
    notBefore: value.notBefore as string,
    notAfter: value.notAfter as string,
    approvedAt: value.approvedAt as string,
    approver: value.approver,
    rotation,
    revocation,
  };
}

export function validateReviewerTrustPolicy(
  input: unknown,
): ReviewerTrustPolicy {
  const value = assertExactObject(input, POLICY_KEYS, 'reviewer trust policy');
  if (value.kind !== 'insights-reviewer-trust-policy' || value.version !== 1)
    throw new Error('Invalid reviewer trust policy kind or version');
  const enrollments = assertArray(
    value.enrollments,
    'reviewer trust policy enrollments',
    1,
    1024,
  ).map(validateReviewerEnrollment);
  const keyIds = new Set<string>();
  const pairs = new Set<string>();
  const publicKeys = new Set<string>();
  for (const enrollment of enrollments) {
    if (keyIds.has(enrollment.keyId))
      throw new Error('Duplicate reviewer keyId');
    keyIds.add(enrollment.keyId);
    const pair = JSON.stringify([enrollment.principal, enrollment.keyId]);
    if (pairs.has(pair)) throw new Error('Duplicate reviewer principal/keyId');
    pairs.add(pair);
    const publicKey = createPublicKey(enrollment.publicKeyPem)
      .export({ type: 'spki', format: 'der' })
      .toString('hex');
    if (publicKeys.has(publicKey))
      throw new Error('Duplicate reviewer public key');
    publicKeys.add(publicKey);
  }
  for (const enrollment of enrollments) {
    if (enrollment.rotation === null) continue;
    const previous = enrollments.find(
      (candidate) =>
        candidate.principal === enrollment.principal &&
        candidate.keyId === enrollment.rotation!.previousKeyId,
    );
    if (!previous)
      throw new Error('Reviewer rotation references an unknown previous key');
    assertRotationWithinPrevious(enrollment, previous);
  }
  return { kind: 'insights-reviewer-trust-policy', version: 1, enrollments };
}

/**
 * Rotation must overlap the previous key and may not widen scope, models or
 * configurations. Both direct policy validation and the rotation helper use
 * this same invariant so a hand-built policy cannot grant a wider role.
 */
function assertRotationWithinPrevious(
  next: ReviewerEnrollment,
  previous: ReviewerEnrollment,
): void {
  if (next.rotation === null)
    throw new Error('Reviewer rotation metadata is missing');
  const previousNotBefore = Date.parse(previous.notBefore);
  const previousNotAfter = Date.parse(previous.notAfter);
  const nextNotBefore = Date.parse(next.notBefore);
  const nextNotAfter = Date.parse(next.notAfter);
  if (nextNotBefore > previousNotAfter || nextNotAfter < previousNotBefore)
    throw new Error('Rotation must overlap the previous key validity');
  const rotatedAt = Date.parse(next.rotation.rotatedAt);
  if (rotatedAt < previousNotBefore || rotatedAt > previousNotAfter)
    throw new Error('Rotation time is outside the previous key validity');
  if (
    next.scopes.some((scope) => {
      const previousScope = previous.scopes.find(
        (candidate) => candidate.datasetRevision === scope.datasetRevision,
      );
      return (
        previousScope === undefined ||
        scope.taskKeys.some(
          (taskKey) => !previousScope.taskKeys.includes(taskKey),
        )
      );
    })
  )
    throw new Error('Rotation cannot widen reviewer dataset/task scope');
  if (
    next.allowedModelIds.some(
      (modelId) => !previous.allowedModelIds.includes(modelId),
    )
  )
    throw new Error('Rotation cannot widen allowed models');
  if (
    next.allowedConfigSha256.some(
      (configSha256) => !previous.allowedConfigSha256.includes(configSha256),
    )
  )
    throw new Error('Rotation cannot widen allowed configurations');
}

export function reviewerEnrollmentState(
  enrollment: ReviewerEnrollment,
  at: string,
): ReviewerEnrollmentState {
  const current = assertCanonicalTime(at, 'at');
  const notBefore = assertCanonicalTime(enrollment.notBefore, 'notBefore');
  const notAfter = assertCanonicalTime(enrollment.notAfter, 'notAfter');
  if (enrollment.revocation !== null) return 'revoked';
  if (current < notBefore) return 'not-yet-valid';
  if (current >= notAfter) return 'expired';
  return 'active';
}

export function findReviewerEnrollment(
  policy: ReviewerTrustPolicy,
  principal: string,
  keyId: string,
): ReviewerEnrollment | undefined {
  assertIdentifier(principal, 'principal');
  assertIdentifier(keyId, 'keyId');
  return policy.enrollments.find(
    (enrollment) =>
      enrollment.principal === principal && enrollment.keyId === keyId,
  );
}

export function reviewerScopeCovers(
  enrollment: ReviewerEnrollment,
  datasetRevision: string,
  taskKey: string,
): boolean {
  assertRevision(datasetRevision, 'datasetRevision');
  assertIdentifier(taskKey, 'taskKey');
  return enrollment.scopes.some(
    (scope) =>
      scope.datasetRevision === datasetRevision &&
      scope.taskKeys.includes(taskKey),
  );
}

export function assertReviewerEnrollmentActive(
  enrollment: ReviewerEnrollment,
  at: string,
): void {
  const state = reviewerEnrollmentState(enrollment, at);
  if (state !== 'active') throw new Error(`Reviewer enrollment is ${state}`);
}

/**
 * Project the richer trust policy onto the frozen v1 verifier policy shape.
 * Only public enrollment fields are exposed; no private or run data is added.
 */
export function toReviewerVerifierPolicy(input: unknown): {
  version: 1;
  principals: Array<{
    principal: string;
    keyId: string;
    publicKeyPem: string;
    allowedModelIds: string[];
    allowedConfigSha256: string[];
    notBefore: string;
    notAfter: string;
    revokedAt: string | null;
  }>;
} {
  const policy = validateReviewerTrustPolicy(input);
  return {
    version: 1,
    principals: policy.enrollments
      .map((enrollment) => ({
        principal: enrollment.principal,
        keyId: enrollment.keyId,
        publicKeyPem: enrollment.publicKeyPem,
        allowedModelIds: [...enrollment.allowedModelIds],
        allowedConfigSha256: [...enrollment.allowedConfigSha256],
        notBefore: enrollment.notBefore,
        notAfter: enrollment.notAfter,
        revokedAt: enrollment.revocation?.revokedAt ?? null,
      }))
      .sort(
        (left, right) =>
          Buffer.compare(
            Buffer.from(left.principal, 'utf8'),
            Buffer.from(right.principal, 'utf8'),
          ) ||
          Buffer.compare(
            Buffer.from(left.keyId, 'utf8'),
            Buffer.from(right.keyId, 'utf8'),
          ),
      ),
  };
}

/**
 * Append a revocation to one enrollment. The returned policy is a new value;
 * the input policy and enrollment are never mutated. Re-revocation is rejected
 * because trust-policy history is append-only, not an in-place edit.
 */
export function revokeReviewerEnrollment(
  policyInput: unknown,
  requestInput: unknown,
): ReviewerTrustPolicy {
  const policy = validateReviewerTrustPolicy(policyInput);
  const request = assertExactObject(
    requestInput,
    REVOCATION_REQUEST_KEYS,
    'reviewer revocation request',
  );
  assertIdentifier(request.principal, 'principal');
  assertIdentifier(request.keyId, 'keyId');
  const revokedAt = assertCanonicalTime(request.revokedAt, 'revokedAt');
  assertBoundedText(request.reason, 'revocation reason');
  assertIdentifier(request.approver, 'approver');
  if (request.approver === request.principal)
    throw new Error('Revocation approver must differ from the principal');
  const enrollment = policy.enrollments.find(
    (candidate) =>
      candidate.principal === request.principal &&
      candidate.keyId === request.keyId,
  );
  if (!enrollment) throw new Error('Reviewer key is not enrolled');
  if (enrollment.revocation !== null)
    throw new Error('Reviewer key is already revoked');
  if (revokedAt < Date.parse(enrollment.approvedAt))
    throw new Error('Revocation cannot precede enrollment approval');
  const enrollments = policy.enrollments.map((candidate) =>
    candidate === enrollment
      ? {
          ...candidate,
          revocation: {
            revokedAt: request.revokedAt as string,
            reason: request.reason,
            approver: request.approver as string,
          },
        }
      : candidate,
  );
  return validateReviewerTrustPolicy({
    kind: 'insights-reviewer-trust-policy',
    version: 1,
    enrollments,
  });
}

/**
 * Enroll a rotated key with an explicit overlap, a recorded approver/time and
 * no widened authority. The previous key stays valid until separately revoked.
 */
export function rotateReviewerEnrollment(
  policyInput: unknown,
  requestInput: unknown,
): ReviewerTrustPolicy {
  const policy = validateReviewerTrustPolicy(policyInput);
  const request = assertExactObject(
    requestInput,
    ROTATION_REQUEST_KEYS,
    'reviewer rotation request',
  );
  const at = assertCanonicalTime(request.at, 'at');
  const next = validateReviewerEnrollment(request.enrollment);
  if (next.rotation === null)
    throw new Error('Rotated enrollment must record its previous key');
  const previous = policy.enrollments.find(
    (candidate) =>
      candidate.principal === next.principal &&
      candidate.keyId === next.rotation!.previousKeyId,
  );
  if (!previous)
    throw new Error('Reviewer rotation references an unknown previous key');
  if (previous.revocation !== null)
    throw new Error('Cannot rotate from a revoked reviewer key');
  if (policy.enrollments.some((candidate) => candidate.keyId === next.keyId))
    throw new Error('Reviewer key is already enrolled');
  if (previous.publicKeyPem === next.publicKeyPem)
    throw new Error('Rotated reviewer key must differ from the previous key');
  assertRotationWithinPrevious(next, previous);
  if (Date.parse(next.notBefore) > at)
    throw new Error('Rotation key is not valid at the rotation time');
  if (Date.parse(next.rotation.rotatedAt) > at)
    throw new Error('Rotation time is in the future');
  if (Date.parse(next.rotation.rotatedAt) < Date.parse(previous.approvedAt))
    throw new Error('Rotation cannot precede the previous enrollment approval');
  return validateReviewerTrustPolicy({
    kind: 'insights-reviewer-trust-policy',
    version: 1,
    enrollments: [...policy.enrollments, next],
  });
}
