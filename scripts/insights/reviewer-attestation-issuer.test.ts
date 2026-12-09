import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { verifyReviewerAttestation } from './reviewer-attestation';
import {
  issueReviewerAttestation,
  validateReviewerAttestationPayload,
} from './reviewer-attestation-issuer';
import type {
  IssuedReviewerAttestation,
  ReviewerAttestationEnvelope,
  ReviewerAttestationRequest,
  ReviewerIssuanceAuthority,
} from './reviewer-attestation-issuer';
import {
  revokeReviewerEnrollment,
  reviewerEnrollmentState,
  rotateReviewerEnrollment,
  toReviewerVerifierPolicy,
} from './reviewer-attestation-trust';
import type {
  ReviewerEnrollment,
  ReviewerTrustPolicy,
} from './reviewer-attestation-trust';

const now = '2026-06-01T12:00:00Z';
const datasetRevision = 'a'.repeat(40);
const hex = (character: string) => character.repeat(64);
const CONFIG = 'reviewed-config';
const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

interface KeyMaterial {
  publicKeyPem: string;
  privateKey: KeyObject;
}

interface IssuerFixture {
  keys: KeyMaterial;
  enrollment: ReviewerEnrollment;
  policy: ReviewerTrustPolicy;
  request: ReviewerAttestationRequest;
  authority: ReviewerIssuanceAuthority;
}

function keyMaterial(): KeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function fixture(): IssuerFixture {
  const keys = keyMaterial();
  const enrollment: ReviewerEnrollment = {
    kind: 'insights-reviewer-enrollment',
    version: 1,
    principal: 'reviewer-1',
    credentialId: 'credential-reviewer',
    keyId: 'key-1',
    role: 'reviewer',
    publicKeyPem: keys.publicKeyPem,
    allowedModelIds: ['model-1'],
    allowedConfigSha256: [sha256(CONFIG)],
    scopes: [{ datasetRevision, taskKeys: ['task-1'] }],
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    approvedAt: '2025-12-01T00:00:00Z',
    approver: 'operator-1',
    rotation: null,
    revocation: null,
  };
  const policy: ReviewerTrustPolicy = {
    kind: 'insights-reviewer-trust-policy',
    version: 1,
    enrollments: [enrollment],
  };
  const request: ReviewerAttestationRequest = {
    principal: 'reviewer-1',
    taskKey: 'task-1',
    recordId: 'record-1',
    scopeFingerprint: hex('a'),
    verdict: 'accept',
    issuedAt: '2026-06-01T11:00:00Z',
    expiresAt: '2026-06-01T13:00:00Z',
    reviewed: {
      packet: 'packet-bytes',
      proposal: 'proposal-bytes',
      config: CONFIG,
      promptPolicy: 'prompt-policy',
      schemaPolicy: 'schema-policy',
      toolPolicy: 'tool-policy',
      evidenceIds: ['evidence-a', 'evidence-b'],
      modelId: 'model-1',
      providerId: 'provider-1',
    },
  };
  const authority: ReviewerIssuanceAuthority = {
    keyId: 'key-1',
    privateKey: keys.privateKey,
    trustPolicy: policy,
    datasetRevision,
    now,
  };
  return { keys, enrollment, policy, request, authority };
}

function issue(f: IssuerFixture): IssuedReviewerAttestation {
  return issueReviewerAttestation(f.request, f.authority);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function check(
  issued: IssuedReviewerAttestation,
  policy: ReviewerTrustPolicy,
  envelope: ReviewerAttestationEnvelope = issued.envelope,
  expected = issued.bindings,
) {
  return verifyReviewerAttestation(
    envelope,
    toReviewerVerifierPolicy(policy),
    expected,
    now,
  );
}

describe('reviewer attestation issuance', () => {
  test('issues a statement that verifies with the v1 verifier', () => {
    const f = fixture();
    const issued = issue(f);
    expect(check(issued, f.policy)).toEqual({
      principal: 'reviewer-1',
      keyId: 'key-1',
      recordId: 'record-1',
      scopeFingerprint: hex('a'),
      verdict: 'accept',
    });
    expect(issued.bindings.packetSha256).toBe(sha256('packet-bytes'));
    expect(issued.bindings.proposalSha256).toBe(sha256('proposal-bytes'));
    expect(issued.bindings.configSha256).toBe(sha256(CONFIG));
    expect(issued.bindings.promptPolicySha256).toBe(sha256('prompt-policy'));
    expect(issued.bindings.schemaPolicySha256).toBe(sha256('schema-policy'));
    expect(issued.bindings.toolPolicySha256).toBe(sha256('tool-policy'));
    expect(validateReviewerAttestationPayload(issued.envelope.payload)).toEqual(
      issued.envelope.payload,
    );
  });

  test('never signs arbitrary caller bytes or unbound digests', () => {
    const f = fixture();
    const first = issue(f);
    f.request.reviewed.proposal = 'different-proposal-bytes';
    const second = issue(f);
    expect(second.bindings.proposalSha256).not.toBe(
      first.bindings.proposalSha256,
    );
    expect(() =>
      check(first, f.policy, first.envelope, second.bindings),
    ).toThrow('Attestation binding mismatch');
  });

  test('rejects tampered payload, signature and expected digest', () => {
    const f = fixture();
    const issued = issue(f);

    const payloadTamper = clone(issued.envelope);
    payloadTamper.payload.verdict = 'reject';
    expect(() => check(issued, f.policy, payloadTamper)).toThrow();

    const signatureTamper = clone(issued.envelope);
    signatureTamper.signature = `${signatureTamper.signature.slice(0, -1)}${
      signatureTamper.signature.endsWith('A') ? 'B' : 'A'
    }`;
    expect(() => check(issued, f.policy, signatureTamper)).toThrow();

    expect(() =>
      check(issued, f.policy, issued.envelope, {
        ...issued.bindings,
        packetSha256: hex('b'),
      }),
    ).toThrow('Attestation binding mismatch');
    expect(() =>
      check(issued, f.policy, issued.envelope, {
        ...issued.bindings,
        evidenceIds: ['evidence-b', 'evidence-a'],
      }),
    ).toThrow();
  });

  test('rejects a forged, unenrolled or revoked signing key', () => {
    const f = fixture();
    const forged = keyMaterial();

    const forgedAuthority = { ...f.authority, privateKey: forged.privateKey };
    expect(() => issueReviewerAttestation(f.request, forgedAuthority)).toThrow(
      'does not match the enrolled reviewer key',
    );

    const unknownAuthority = { ...f.authority, keyId: 'key-2' };
    expect(() => issueReviewerAttestation(f.request, unknownAuthority)).toThrow(
      'not enrolled',
    );

    const revokedPolicy = revokeReviewerEnrollment(f.policy, {
      principal: 'reviewer-1',
      keyId: 'key-1',
      revokedAt: now,
      reason: 'suspected compromise',
      approver: 'operator-2',
    });
    const revokedAuthority = { ...f.authority, trustPolicy: revokedPolicy };
    expect(() => issueReviewerAttestation(f.request, revokedAuthority)).toThrow(
      'revoked',
    );

    const expiredAuthority = { ...f.authority, now: '2027-02-01T00:00:00Z' };
    expect(() =>
      issueReviewerAttestation(
        {
          ...f.request,
          issuedAt: '2027-01-10T00:00:00Z',
          expiresAt: '2027-01-11T00:00:00Z',
        },
        expiredAuthority,
      ),
    ).toThrow();
  });

  test('rejects out-of-scope tasks, datasets, models and configurations', () => {
    for (const mutate of [
      (f: IssuerFixture) => {
        f.request.taskKey = 'task-2';
      },
      (f: IssuerFixture) => {
        f.authority.datasetRevision = 'b'.repeat(40);
      },
      (f: IssuerFixture) => {
        f.request.reviewed.modelId = 'model-2';
      },
      (f: IssuerFixture) => {
        f.request.reviewed.config = 'other-config';
      },
      (f: IssuerFixture) => {
        f.enrollment.scopes[0].taskKeys = ['task-2'];
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(() => issue(f)).toThrow();
    }
  });

  test('rejects malformed requests before signing', () => {
    for (const mutate of [
      (f: IssuerFixture) => {
        (f.request as ReviewerAttestationRequest & { extra?: boolean }).extra =
          true;
      },
      (f: IssuerFixture) => {
        f.request.reviewed.evidenceIds = ['evidence-b', 'evidence-a'];
      },
      (f: IssuerFixture) => {
        f.request.reviewed.evidenceIds = ['evidence-a', 'evidence-a'];
      },
      (f: IssuerFixture) => {
        f.request.reviewed.packet = '';
      },
      (f: IssuerFixture) => {
        f.request.scopeFingerprint = hex('A');
      },
      (f: IssuerFixture) => {
        f.authority.privateKey = generateKeyPairSync('ec', {
          namedCurve: 'prime256v1',
        }).privateKey;
      },
      (f: IssuerFixture) => {
        f.authority.now = '2026-06-01T12:00:00+00:00';
      },
      (f: IssuerFixture) => {
        f.request.expiresAt = f.request.issuedAt;
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(() => issue(f)).toThrow();
    }
  });

  test('rotation overlaps, narrows authority and leaves prior statements intact', () => {
    const f = fixture();
    const first = issue(f);
    const next = keyMaterial();
    const rotatedEnrollment: ReviewerEnrollment = {
      ...f.enrollment,
      keyId: 'key-2',
      credentialId: 'credential-reviewer-2',
      publicKeyPem: next.publicKeyPem,
      notBefore: '2026-05-01T00:00:00Z',
      notAfter: '2027-06-01T00:00:00Z',
      approvedAt: '2026-05-01T00:00:00Z',
      rotation: {
        rotatedAt: '2026-05-01T00:00:00Z',
        previousKeyId: 'key-1',
        approver: 'operator-2',
      },
    };
    const rotated = rotateReviewerEnrollment(f.policy, {
      enrollment: rotatedEnrollment,
      at: now,
    });
    expect(rotated.enrollments).toHaveLength(2);
    expect(f.policy.enrollments).toHaveLength(1);
    expect(reviewerEnrollmentState(rotated.enrollments[0]!, now)).toBe(
      'active',
    );
    expect(reviewerEnrollmentState(rotated.enrollments[1]!, now)).toBe(
      'active',
    );

    const revoked = revokeReviewerEnrollment(rotated, {
      principal: 'reviewer-1',
      keyId: 'key-1',
      revokedAt: now,
      reason: 'rotation complete',
      approver: 'operator-2',
    });
    expect(reviewerEnrollmentState(revoked.enrollments[0]!, now)).toBe(
      'revoked',
    );
    expect(toReviewerVerifierPolicy(revoked).principals[0]!.revokedAt).toBe(
      now,
    );
    expect(check(first, f.policy).principal).toBe('reviewer-1');
    expect(() =>
      issueReviewerAttestation(f.request, {
        ...f.authority,
        trustPolicy: revoked,
      }),
    ).toThrow('revoked');

    const nextAuthority = {
      ...f.authority,
      keyId: 'key-2',
      privateKey: next.privateKey,
      trustPolicy: revoked,
    };
    const second = issueReviewerAttestation(f.request, nextAuthority);
    expect(second.envelope.payload.keyId).toBe('key-2');
    expect(check(second, revoked).keyId).toBe('key-2');
  });

  test('rotation fails closed on gaps, widened scope and repeated revocation', () => {
    const f = fixture();
    const next = keyMaterial();
    const base = {
      ...f.enrollment,
      keyId: 'key-2',
      credentialId: 'credential-reviewer-2',
      publicKeyPem: next.publicKeyPem,
      approvedAt: '2026-05-01T00:00:00Z',
      rotation: {
        rotatedAt: '2026-05-01T00:00:00Z',
        previousKeyId: 'key-1',
        approver: 'operator-2',
      },
    };

    const gap = {
      ...base,
      notBefore: '2027-02-01T00:00:00Z',
      notAfter: '2027-06-01T00:00:00Z',
    };
    expect(() =>
      rotateReviewerEnrollment(f.policy, { enrollment: gap, at: now }),
    ).toThrow('overlap');

    const widened = {
      ...base,
      scopes: [{ datasetRevision, taskKeys: ['task-2'] }],
    };
    expect(() =>
      rotateReviewerEnrollment(f.policy, { enrollment: widened, at: now }),
    ).toThrow('widen');

    const revoked = revokeReviewerEnrollment(f.policy, {
      principal: 'reviewer-1',
      keyId: 'key-1',
      revokedAt: now,
      reason: 'retired',
      approver: 'operator-2',
    });
    expect(() =>
      revokeReviewerEnrollment(revoked, {
        principal: 'reviewer-1',
        keyId: 'key-1',
        revokedAt: now,
        reason: 'retired again',
        approver: 'operator-2',
      }),
    ).toThrow('already revoked');
  });
});
