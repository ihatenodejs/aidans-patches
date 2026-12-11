// Reviewer decision attestation for one finalized benchmark run.
//
// The finalize command writes the unsigned `benchmark-review.json` manifest for
// the reports it produced. An independent reviewer signs that exact manifest
// offline with an Ed25519 key (`scripts/reviewer-attest.ts`); the private key
// never enters this repository, the finalize command, or its output.
//
// The signed attestation is a closed document: exact schema/kind, reviewer
// identity, the reviewer public-key fingerprint, the run provenance, and one
// report entry per finalized member. Verification authenticates the exact
// canonical-JSON bytes against an explicitly supplied public key; it never
// trusts a key embedded in the statement.

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { isPlainObject, sha256Hex } from './paths';
import { canonicalJson } from './publisher';

export const REVIEWER_ATTESTATION_SCHEMA_VERSION = 1;
export const REVIEWER_ATTESTATION_KIND =
  'insights-review-reviewer-decision-attestation';

export type ReviewerAttestationRole = 'extractor' | 'analyst' | 'reviewer';
export type ReviewerAttestationVerdict = 'passed' | 'failed';
export type ReviewerAttestationDecision = 'accept';

export interface ReviewerAttestationReport {
  role: ReviewerAttestationRole;
  selector: string;
  path: string;
  sha256: string;
  verdict: ReviewerAttestationVerdict;
  accuracy: number;
}

/** Closed, unsigned manifest for exactly one finalized benchmark run. */
export interface ReviewerAttestationManifest {
  schemaVersion: typeof REVIEWER_ATTESTATION_SCHEMA_VERSION;
  kind: typeof REVIEWER_ATTESTATION_KIND;
  reviewerId: string;
  reviewerPublicKeySha256: string;
  signedAtIso: string;
  decision: ReviewerAttestationDecision;
  datasetCommit: string;
  promptPolicyDigest: string;
  reports: ReviewerAttestationReport[];
}

export interface ReviewerAttestation extends ReviewerAttestationManifest {
  /** Base64 Ed25519 signature over canonical JSON of the manifest. */
  signature: string;
}

export interface ReviewerAttestationVerification {
  ok: boolean;
  reasons: string[];
}

export interface FinalizedReviewReport {
  role: ReviewerAttestationRole;
  selector: string;
  path: string;
  /** Exact report bytes that were written to `path`. */
  reportBytes: string | Uint8Array;
  verdict: ReviewerAttestationVerdict;
  accuracy: number;
}

export interface BuildReviewerAttestationManifestOptions {
  datasetCommit: string;
  promptPolicyDigest: string;
  reports: readonly FinalizedReviewReport[];
  /** Omitted for the unsigned manifest written by `benchmark finalize`. */
  reviewerId?: string;
  reviewerPublicKeySha256?: string;
  signedAtIso?: string;
}

const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ROLES: Record<ReviewerAttestationRole, true> = {
  extractor: true,
  analyst: true,
  reviewer: true,
};
const VERDICTS: Record<ReviewerAttestationVerdict, true> = {
  passed: true,
  failed: true,
};

const MANIFEST_KEYS = [
  'schemaVersion',
  'kind',
  'reviewerId',
  'reviewerPublicKeySha256',
  'signedAtIso',
  'decision',
  'datasetCommit',
  'promptPolicyDigest',
  'reports',
] as const;
const ATTESTATION_KEYS = [...MANIFEST_KEYS, 'signature'] as const;
const REPORT_KEYS = [
  'role',
  'selector',
  'path',
  'sha256',
  'verdict',
  'accuracy',
] as const;

type NormalizeResult =
  | { ok: true; manifest: ReviewerAttestationManifest }
  | { ok: false; reasons: string[] };

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return (
    actual.length === wanted.length &&
    actual.every((key, index) => key === wanted[index])
  );
}

function normalizeReports(
  value: unknown,
  reasons: string[],
): ReviewerAttestationReport[] {
  if (!Array.isArray(value) || value.length === 0) {
    reasons.push('REVIEWER_ATTESTATION_REPORTS_EMPTY');
    return [];
  }
  const reports: ReviewerAttestationReport[] = [];
  const seenRoleSelector = new Set<string>();
  const seenPath = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const raw = value[index];
    if (!isPlainObject(raw) || !hasExactKeys(raw, REPORT_KEYS)) {
      reasons.push(`REVIEWER_ATTESTATION_REPORT_INVALID:${index}`);
      continue;
    }
    const role = raw['role'];
    const selector = raw['selector'];
    const path = raw['path'];
    const sha256 = raw['sha256'];
    const verdict = raw['verdict'];
    const accuracy = raw['accuracy'];
    const reportReasons: string[] = [];
    if (typeof role !== 'string' || !ROLES[role as ReviewerAttestationRole])
      reportReasons.push('role');
    if (typeof selector !== 'string' || selector.length === 0)
      reportReasons.push('selector');
    if (typeof path !== 'string' || path.length === 0)
      reportReasons.push('path');
    if (typeof sha256 !== 'string' || !SHA256.test(sha256))
      reportReasons.push('sha256');
    if (
      typeof verdict !== 'string' ||
      !VERDICTS[verdict as ReviewerAttestationVerdict]
    )
      reportReasons.push('verdict');
    if (
      typeof accuracy !== 'number' ||
      !Number.isFinite(accuracy) ||
      accuracy < 0 ||
      accuracy > 1
    )
      reportReasons.push('accuracy');
    if (reportReasons.length > 0) {
      reasons.push(
        `REVIEWER_ATTESTATION_REPORT_INVALID:${index}:${reportReasons.join(',')}`,
      );
      continue;
    }
    const roleKey = `${role as string}\u0000${selector as string}`;
    if (seenRoleSelector.has(roleKey)) {
      reasons.push(
        `REVIEWER_ATTESTATION_REPORT_DUPLICATE:${index}:role-selector`,
      );
      continue;
    }
    if (seenPath.has(path as string)) {
      reasons.push(`REVIEWER_ATTESTATION_REPORT_DUPLICATE:${index}:path`);
      continue;
    }
    seenRoleSelector.add(roleKey);
    seenPath.add(path as string);
    reports.push({
      role: role as ReviewerAttestationRole,
      selector: selector as string,
      path: path as string,
      sha256: sha256 as string,
      verdict: verdict as ReviewerAttestationVerdict,
      accuracy: accuracy as number,
    });
  }
  return reports;
}

/**
 * Normalize a manifest to exactly the closed schema. `requireIdentity` rejects
 * the empty reviewer fields used by the unsigned review manifest.
 */
function normalizeManifest(
  value: unknown,
  options: { requireIdentity: boolean; allowSignature: boolean },
): NormalizeResult {
  if (!isPlainObject(value)) {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_NOT_OBJECT'] };
  }
  const expectedKeys = options.allowSignature
    ? ATTESTATION_KEYS
    : MANIFEST_KEYS;
  if (!hasExactKeys(value, expectedKeys)) {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_KEYS_INVALID'] };
  }
  const reasons: string[] = [];
  if (value['schemaVersion'] !== REVIEWER_ATTESTATION_SCHEMA_VERSION) {
    reasons.push('REVIEWER_ATTESTATION_SCHEMA_VERSION_INVALID');
  }
  if (value['kind'] !== REVIEWER_ATTESTATION_KIND) {
    reasons.push('REVIEWER_ATTESTATION_KIND_INVALID');
  }
  const reviewerId = value['reviewerId'];
  if (
    typeof reviewerId !== 'string' ||
    (options.requireIdentity && reviewerId.length === 0)
  ) {
    reasons.push('REVIEWER_ATTESTATION_REVIEWER_ID_INVALID');
  }
  const reviewerPublicKeySha256 = value['reviewerPublicKeySha256'];
  if (
    typeof reviewerPublicKeySha256 !== 'string' ||
    (!options.requireIdentity && reviewerPublicKeySha256.length === 0
      ? false
      : !SHA256.test(reviewerPublicKeySha256))
  ) {
    reasons.push('REVIEWER_ATTESTATION_PUBLIC_KEY_SHA256_INVALID');
  }
  const signedAtIso = value['signedAtIso'];
  if (
    typeof signedAtIso !== 'string' ||
    (!options.requireIdentity && signedAtIso.length === 0
      ? false
      : !ISO_TIMESTAMP.test(signedAtIso) ||
        !Number.isFinite(Date.parse(signedAtIso)))
  ) {
    reasons.push('REVIEWER_ATTESTATION_SIGNED_AT_INVALID');
  }
  if (value['decision'] !== 'accept') {
    reasons.push('REVIEWER_ATTESTATION_DECISION_INVALID');
  }
  const datasetCommit = value['datasetCommit'];
  if (typeof datasetCommit !== 'string' || !COMMIT.test(datasetCommit)) {
    reasons.push('REVIEWER_ATTESTATION_DATASET_COMMIT_INVALID');
  }
  const promptPolicyDigest = value['promptPolicyDigest'];
  if (
    typeof promptPolicyDigest !== 'string' ||
    !SHA256.test(promptPolicyDigest)
  ) {
    reasons.push('REVIEWER_ATTESTATION_PROMPT_POLICY_DIGEST_INVALID');
  }
  const reports = normalizeReports(value['reports'], reasons);
  if (reasons.length > 0) {
    return { ok: false, reasons };
  }
  return {
    ok: true,
    manifest: {
      schemaVersion: REVIEWER_ATTESTATION_SCHEMA_VERSION,
      kind: REVIEWER_ATTESTATION_KIND,
      reviewerId: reviewerId as string,
      reviewerPublicKeySha256: reviewerPublicKeySha256 as string,
      signedAtIso: signedAtIso as string,
      decision: 'accept',
      datasetCommit: datasetCommit as string,
      promptPolicyDigest: promptPolicyDigest as string,
      reports,
    },
  };
}

/**
 * Build the closed manifest over finalized member summaries and their exact
 * report bytes. Reviewer identity fields stay empty for the unsigned review
 * manifest; the signer completes them before signing.
 */
export function buildReviewerAttestationManifest(
  options: BuildReviewerAttestationManifestOptions,
): ReviewerAttestationManifest {
  const manifest = {
    schemaVersion: REVIEWER_ATTESTATION_SCHEMA_VERSION,
    kind: REVIEWER_ATTESTATION_KIND,
    reviewerId: options.reviewerId ?? '',
    reviewerPublicKeySha256: options.reviewerPublicKeySha256 ?? '',
    signedAtIso: options.signedAtIso ?? '',
    decision: 'accept' as const,
    datasetCommit: options.datasetCommit,
    promptPolicyDigest: options.promptPolicyDigest,
    reports: options.reports.map((report) => ({
      role: report.role,
      selector: report.selector,
      path: report.path,
      sha256: sha256Hex(report.reportBytes),
      verdict: report.verdict,
      accuracy: report.accuracy,
    })),
  };
  const normalized = normalizeManifest(manifest, {
    requireIdentity: false,
    allowSignature: false,
  });
  if (!normalized.ok) {
    throw new Error(
      `invalid reviewer decision review manifest: ${normalized.reasons.join('; ')}`,
    );
  }
  return normalized.manifest;
}

/**
 * Complete an unsigned review manifest with reviewer identity. Reports,
 * decision and run provenance are validated unchanged.
 */
export function completeReviewerAttestationManifest(
  review: unknown,
  identity: {
    reviewerId: string;
    reviewerPublicKeySha256: string;
    signedAtIso: string;
  },
): ReviewerAttestationManifest {
  const normalized = normalizeManifest(review, {
    requireIdentity: false,
    allowSignature: false,
  });
  if (!normalized.ok) {
    throw new Error(
      `invalid reviewer decision review manifest: ${normalized.reasons.join('; ')}`,
    );
  }
  const completed = normalizeManifest(
    {
      ...normalized.manifest,
      reviewerId: identity.reviewerId,
      reviewerPublicKeySha256: identity.reviewerPublicKeySha256,
      signedAtIso: identity.signedAtIso,
    },
    { requireIdentity: true, allowSignature: false },
  );
  if (!completed.ok) {
    throw new Error(
      `invalid reviewer attestation identity: ${completed.reasons.join('; ')}`,
    );
  }
  return completed.manifest;
}

/**
 * Sign the canonical JSON of the manifest (without a signature field) with an
 * Ed25519 private key. The key is used in memory only.
 */
export function signReviewerAttestation(
  manifest: ReviewerAttestationManifest,
  privateKeyPem: string,
): ReviewerAttestation {
  const normalized = normalizeManifest(manifest, {
    requireIdentity: true,
    allowSignature: false,
  });
  if (!normalized.ok) {
    throw new Error(
      `invalid reviewer attestation manifest: ${normalized.reasons.join('; ')}`,
    );
  }
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('reviewer attestation signing key must be Ed25519');
  }
  const signature = sign(
    null,
    Buffer.from(canonicalJson(normalized.manifest), 'utf8'),
    privateKey,
  ).toString('base64');
  return { ...normalized.manifest, signature };
}

/**
 * Verify an attestation against an explicitly supplied public key, failing
 * closed on any schema, identity, fingerprint, or signature mismatch.
 */
export function verifyReviewerAttestation(
  attestation: unknown,
  publicKeyPem: string,
): ReviewerAttestationVerification {
  const normalized = normalizeManifest(attestation, {
    requireIdentity: true,
    allowSignature: true,
  });
  if (!normalized.ok) {
    return { ok: false, reasons: normalized.reasons };
  }
  const signature = (attestation as Record<string, unknown>)['signature'];
  if (
    typeof signature !== 'string' ||
    signature.length === 0 ||
    !BASE64.test(signature)
  ) {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_SIGNATURE_INVALID'] };
  }
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_PUBLIC_KEY_INVALID'] };
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_KEY_TYPE_INVALID'] };
  }
  const expectedPublicKeySha256 = sha256Hex(publicKeyPem);
  if (normalized.manifest.reviewerPublicKeySha256 !== expectedPublicKeySha256) {
    return {
      ok: false,
      reasons: ['REVIEWER_ATTESTATION_PUBLIC_KEY_MISMATCH'],
    };
  }
  const signatureBytes = Buffer.from(signature, 'base64');
  if (signatureBytes.length !== 64) {
    return { ok: false, reasons: ['REVIEWER_ATTESTATION_SIGNATURE_INVALID'] };
  }
  const valid = verify(
    null,
    Buffer.from(canonicalJson(normalized.manifest), 'utf8'),
    publicKey,
    signatureBytes,
  );
  return valid
    ? { ok: true, reasons: [] }
    : { ok: false, reasons: ['REVIEWER_ATTESTATION_SIGNATURE_INVALID'] };
}
