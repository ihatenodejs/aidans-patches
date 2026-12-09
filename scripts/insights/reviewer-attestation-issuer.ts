import {
  KeyObject,
  createHash,
  createPublicKey,
  sign,
  verify,
} from 'node:crypto';
import { fingerprint } from './canonical';
import {
  assertCanonicalTime,
  assertDigest,
  assertEd25519PublicKeyPem,
  assertExactObject,
  assertIdentifier,
  assertRevision,
  assertReviewerEnrollmentActive,
  assertStringList,
  findReviewerEnrollment,
  reviewerScopeCovers,
  validateReviewerTrustPolicy,
} from './reviewer-attestation-trust';
import type {
  ReviewerAttestationVerdict,
  ReviewerTrustPolicy,
} from './reviewer-attestation-trust';

/**
 * Domain separator shared with the v1 verifier. The signing service signs this
 * prefix plus the lowercase hex SHA-256 of the RFC 8785 payload, never raw
 * caller bytes.
 */
export const REVIEWER_ATTESTATION_DOMAIN = 'insights-reviewer-attestation-v1\n';

export const REVIEWER_ATTESTATION_BINDING_KEYS = [
  'principal',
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
] as const;

export const REVIEWER_ATTESTATION_PAYLOAD_KEYS = [
  'kind',
  'version',
  'keyId',
  'issuedAt',
  'expiresAt',
  'verdict',
  ...REVIEWER_ATTESTATION_BINDING_KEYS,
] as const;

export interface ReviewerAttestationBindings {
  principal: string;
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
}

export interface ReviewerAttestationPayload extends ReviewerAttestationBindings {
  kind: 'insights-reviewer-attestation';
  version: 1;
  keyId: string;
  issuedAt: string;
  expiresAt: string;
  verdict: ReviewerAttestationVerdict;
}

export interface ReviewerAttestationEnvelope {
  version: 1;
  payload: ReviewerAttestationPayload;
  signature: string;
}

/**
 * Exact reviewed bytes. The issuer hashes these inputs; callers cannot supply
 * precomputed digests or arbitrary bytes for the signature preimage.
 */
export interface ReviewerReviewedInputs {
  packet: Uint8Array | string;
  proposal: Uint8Array | string;
  config: Uint8Array | string;
  promptPolicy: Uint8Array | string;
  schemaPolicy: Uint8Array | string;
  toolPolicy: Uint8Array | string;
  evidenceIds: string[];
  modelId: string;
  providerId: string;
}

export interface ReviewerAttestationRequest {
  principal: string;
  taskKey: string;
  recordId: string;
  scopeFingerprint: string;
  verdict: ReviewerAttestationVerdict;
  issuedAt: string;
  expiresAt: string;
  reviewed: ReviewerReviewedInputs;
}

export interface ReviewerIssuanceAuthority {
  keyId: string;
  privateKey: KeyObject;
  trustPolicy: ReviewerTrustPolicy;
  datasetRevision: string;
  now: string;
}

export interface IssuedReviewerAttestation {
  envelope: ReviewerAttestationEnvelope;
  /**
   * Recomputed bindings for a verifier's expected input. This is not an
   * authorization; verification still needs independent expected inputs, a
   * trusted policy and a trusted clock.
   */
  bindings: ReviewerAttestationBindings;
}

const REQUEST_KEYS = [
  'principal',
  'taskKey',
  'recordId',
  'scopeFingerprint',
  'verdict',
  'issuedAt',
  'expiresAt',
  'reviewed',
] as const;
const REVIEWED_KEYS = [
  'packet',
  'proposal',
  'config',
  'promptPolicy',
  'schemaPolicy',
  'toolPolicy',
  'evidenceIds',
  'modelId',
  'providerId',
] as const;
const AUTHORITY_KEYS = [
  'keyId',
  'privateKey',
  'trustPolicy',
  'datasetRevision',
  'now',
] as const;
const IDENTIFIER_KEYS = [
  'principal',
  'taskKey',
  'recordId',
  'modelId',
  'providerId',
] as const;
const DIGEST_KEYS = [
  'scopeFingerprint',
  'packetSha256',
  'proposalSha256',
  'configSha256',
  'promptPolicySha256',
  'schemaPolicySha256',
  'toolPolicySha256',
] as const;

function sha256Exact(value: unknown, name: string): string {
  let bytes: Uint8Array;
  if (typeof value === 'string') bytes = Buffer.from(value, 'utf8');
  else if (value instanceof Uint8Array) bytes = value;
  else throw new Error(`${name} must be a string or Uint8Array`);
  if (bytes.length === 0) throw new Error(`${name} must not be empty`);
  return createHash('sha256').update(bytes).digest('hex');
}

function assertSigningKey(value: unknown): KeyObject {
  if (
    !(value instanceof KeyObject) ||
    value.type !== 'private' ||
    value.asymmetricKeyType !== 'ed25519'
  )
    throw new Error('Issuer key must be an Ed25519 private key');
  return value;
}

function samePublicKey(privateKey: KeyObject, publicKeyPem: string): boolean {
  const derived = createPublicKey(privateKey).export({
    type: 'spki',
    format: 'der',
  });
  const enrolled = createPublicKey(publicKeyPem).export({
    type: 'spki',
    format: 'der',
  });
  return Buffer.from(derived).equals(Buffer.from(enrolled));
}

function bindingsFrom(
  value: Record<string, unknown>,
): ReviewerAttestationBindings {
  for (const key of IDENTIFIER_KEYS) assertIdentifier(value[key], key);
  for (const key of DIGEST_KEYS) assertDigest(value[key], key);
  const evidenceIds = assertStringList(
    value.evidenceIds,
    'evidenceIds',
    assertIdentifier,
  );
  return {
    principal: value.principal as string,
    taskKey: value.taskKey as string,
    recordId: value.recordId as string,
    scopeFingerprint: value.scopeFingerprint as string,
    packetSha256: value.packetSha256 as string,
    proposalSha256: value.proposalSha256 as string,
    evidenceIds,
    modelId: value.modelId as string,
    configSha256: value.configSha256 as string,
    promptPolicySha256: value.promptPolicySha256 as string,
    schemaPolicySha256: value.schemaPolicySha256 as string,
    toolPolicySha256: value.toolPolicySha256 as string,
    providerId: value.providerId as string,
  };
}

/**
 * Validate the exact payload shape without checking signature or current time.
 * Gate 2 uses this structural check on a payload already verified by Gate 1.
 */
export function validateReviewerAttestationPayload(
  input: unknown,
): ReviewerAttestationPayload {
  const value = assertExactObject(
    input,
    REVIEWER_ATTESTATION_PAYLOAD_KEYS,
    'reviewer attestation payload',
  );
  if (value.kind !== 'insights-reviewer-attestation' || value.version !== 1)
    throw new Error('Invalid reviewer attestation kind or version');
  assertIdentifier(value.keyId, 'keyId');
  const bindings = bindingsFrom(value);
  if (
    value.verdict !== 'accept' &&
    value.verdict !== 'reject' &&
    value.verdict !== 'defer'
  )
    throw new Error('Invalid verdict');
  const issuedAt = assertCanonicalTime(value.issuedAt, 'issuedAt');
  const expiresAt = assertCanonicalTime(value.expiresAt, 'expiresAt');
  if (expiresAt <= issuedAt)
    throw new Error('Invalid reviewer attestation interval');
  return {
    kind: 'insights-reviewer-attestation',
    version: 1,
    keyId: value.keyId,
    issuedAt: value.issuedAt as string,
    expiresAt: value.expiresAt as string,
    verdict: value.verdict,
    ...bindings,
  };
}

/**
 * Construct and sign only the typed reviewer-attestation statement. Scope,
 * enrollment, model, configuration and key ownership are checked before any
 * signature is produced. This issues a primitive, not an independent review,
 * acceptance event or publication authorization.
 */
export function issueReviewerAttestation(
  requestInput: ReviewerAttestationRequest,
  authorityInput: ReviewerIssuanceAuthority,
): IssuedReviewerAttestation {
  const authority = assertExactObject(
    authorityInput,
    AUTHORITY_KEYS,
    'issuance authority',
  );
  assertIdentifier(authority.keyId, 'keyId');
  const privateKey = assertSigningKey(authority.privateKey);
  const trustPolicy = validateReviewerTrustPolicy(authority.trustPolicy);
  assertRevision(authority.datasetRevision, 'datasetRevision');
  const now = assertCanonicalTime(authority.now, 'now');

  const request = assertExactObject(
    requestInput,
    REQUEST_KEYS,
    'attestation request',
  );
  assertIdentifier(request.principal, 'principal');
  assertIdentifier(request.taskKey, 'taskKey');
  assertIdentifier(request.recordId, 'recordId');
  assertDigest(request.scopeFingerprint, 'scopeFingerprint');
  if (
    request.verdict !== 'accept' &&
    request.verdict !== 'reject' &&
    request.verdict !== 'defer'
  )
    throw new Error('Invalid verdict');
  const issuedAt = assertCanonicalTime(request.issuedAt, 'issuedAt');
  const expiresAt = assertCanonicalTime(request.expiresAt, 'expiresAt');
  if (issuedAt > now) throw new Error('Attestation issuance is in the future');
  if (expiresAt <= now) throw new Error('Attestation would be expired');
  if (expiresAt <= issuedAt)
    throw new Error('Attestation expiry must follow issuance');

  const reviewed = assertExactObject(
    request.reviewed,
    REVIEWED_KEYS,
    'reviewed inputs',
  );
  const evidenceIds = assertStringList(
    reviewed.evidenceIds,
    'evidenceIds',
    assertIdentifier,
  );
  assertIdentifier(reviewed.modelId, 'modelId');
  assertIdentifier(reviewed.providerId, 'providerId');
  const packetSha256 = sha256Exact(reviewed.packet, 'reviewed packet');
  const proposalSha256 = sha256Exact(reviewed.proposal, 'reviewed proposal');
  const configSha256 = sha256Exact(reviewed.config, 'reviewed config');
  const promptPolicySha256 = sha256Exact(
    reviewed.promptPolicy,
    'reviewed prompt policy',
  );
  const schemaPolicySha256 = sha256Exact(
    reviewed.schemaPolicy,
    'reviewed schema policy',
  );
  const toolPolicySha256 = sha256Exact(
    reviewed.toolPolicy,
    'reviewed tool policy',
  );

  const enrollment = findReviewerEnrollment(
    trustPolicy,
    request.principal,
    authority.keyId,
  );
  if (!enrollment) throw new Error('Reviewer key is not enrolled');
  assertEd25519PublicKeyPem(enrollment.publicKeyPem, 'enrolled public key');
  if (!samePublicKey(privateKey, enrollment.publicKeyPem))
    throw new Error('Signing key does not match the enrolled reviewer key');
  assertReviewerEnrollmentActive(enrollment, authority.now);
  if (issuedAt < Date.parse(enrollment.notBefore))
    throw new Error('Attestation predates reviewer enrollment validity');
  if (expiresAt > Date.parse(enrollment.notAfter))
    throw new Error('Attestation exceeds reviewer enrollment validity');
  if (!enrollment.allowedModelIds.includes(reviewed.modelId as string))
    throw new Error('Reviewer model is not authorized');
  if (!enrollment.allowedConfigSha256.includes(configSha256))
    throw new Error('Reviewer configuration is not authorized');
  if (
    !reviewerScopeCovers(
      enrollment,
      authority.datasetRevision as string,
      request.taskKey,
    )
  )
    throw new Error('Reviewer is not authorized for this dataset/task scope');

  const payload: ReviewerAttestationPayload = {
    kind: 'insights-reviewer-attestation',
    version: 1,
    keyId: authority.keyId,
    issuedAt: request.issuedAt as string,
    expiresAt: request.expiresAt as string,
    verdict: request.verdict,
    principal: request.principal,
    taskKey: request.taskKey,
    recordId: request.recordId,
    scopeFingerprint: request.scopeFingerprint as string,
    packetSha256,
    proposalSha256,
    evidenceIds: [...evidenceIds],
    modelId: reviewed.modelId as string,
    configSha256,
    promptPolicySha256,
    schemaPolicySha256,
    toolPolicySha256,
    providerId: reviewed.providerId as string,
  };
  const validated = validateReviewerAttestationPayload(payload);
  const preimage = Buffer.from(
    `${REVIEWER_ATTESTATION_DOMAIN}${fingerprint(validated)}`,
    'utf8',
  );
  const signature = sign(null, preimage, privateKey).toString('base64url');
  if (
    !verify(
      null,
      preimage,
      createPublicKey(privateKey),
      Buffer.from(signature, 'base64url'),
    )
  )
    throw new Error('Issued reviewer attestation did not verify');
  return {
    envelope: { version: 1, payload: validated, signature },
    bindings: {
      principal: validated.principal,
      taskKey: validated.taskKey,
      recordId: validated.recordId,
      scopeFingerprint: validated.scopeFingerprint,
      packetSha256: validated.packetSha256,
      proposalSha256: validated.proposalSha256,
      evidenceIds: [...validated.evidenceIds],
      modelId: validated.modelId,
      configSha256: validated.configSha256,
      promptPolicySha256: validated.promptPolicySha256,
      schemaPolicySha256: validated.schemaPolicySha256,
      toolPolicySha256: validated.toolPolicySha256,
      providerId: validated.providerId,
    },
  };
}
