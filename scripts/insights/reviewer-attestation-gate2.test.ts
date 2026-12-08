import { describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { issueReviewerAttestation } from './reviewer-attestation-issuer';
import type {
  IssuedReviewerAttestation,
  ReviewerAttestationRequest,
  ReviewerIssuanceAuthority,
} from './reviewer-attestation-issuer';
import {
  authorizeReviewerDecision,
  validateGate2Records,
} from './reviewer-attestation-gate2';
import type {
  Gate2AuthorizationRecord,
  Gate2Expectation,
  Gate2Records,
  Gate2RunRecord,
  Gate2ServiceRecord,
} from './reviewer-attestation-gate2';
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

interface Gate2Fixture {
  policy: ReviewerTrustPolicy;
  enrollment: ReviewerEnrollment;
  request: ReviewerAttestationRequest;
  authority: ReviewerIssuanceAuthority;
  issued: IssuedReviewerAttestation;
  service: Gate2ServiceRecord;
  authorization: Gate2AuthorizationRecord;
  run: Gate2RunRecord;
  records: Gate2Records;
  expectation: Gate2Expectation;
}

function keyMaterial(): KeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function enrollmentFor(
  principal: string,
  credentialId: string,
  keyId: string,
  publicKeyPem: string,
  taskKeys = ['task-1'],
): ReviewerEnrollment {
  return {
    kind: 'insights-reviewer-enrollment',
    version: 1,
    principal,
    credentialId,
    keyId,
    role: 'reviewer',
    publicKeyPem,
    allowedModelIds: ['model-1'],
    allowedConfigSha256: [sha256(CONFIG)],
    scopes: [{ datasetRevision, taskKeys }],
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    approvedAt: '2025-12-01T00:00:00Z',
    approver: 'operator-1',
    rotation: null,
    revocation: null,
  };
}

function fixture(): Gate2Fixture {
  const keys = keyMaterial();
  const enrollment = enrollmentFor(
    'reviewer-1',
    'credential-reviewer',
    'key-1',
    keys.publicKeyPem,
  );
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
  const issued = issueReviewerAttestation(request, authority);
  const service: Gate2ServiceRecord = {
    kind: 'insights-review-service',
    version: 1,
    serviceId: 'service-1',
    credentialId: 'credential-service',
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    revokedAt: null,
  };
  const authorization: Gate2AuthorizationRecord = {
    kind: 'insights-reviewer-authorization',
    version: 1,
    authorizationId: 'authorization-1',
    serviceId: 'service-1',
    reviewer: {
      principal: 'reviewer-1',
      credentialId: 'credential-reviewer',
      keyId: 'key-1',
    },
    datasetRevision,
    taskKeys: ['task-1'],
    notBefore: '2026-01-01T00:00:00Z',
    notAfter: '2027-01-01T00:00:00Z',
    revokedAt: null,
  };
  const run: Gate2RunRecord = {
    kind: 'insights-reviewer-run',
    version: 1,
    runId: 'run-1',
    invocationId: 'invocation-1',
    authorizationId: 'authorization-1',
    serviceId: 'service-1',
    serviceCredentialId: 'credential-service',
    startedAt: '2026-06-01T10:30:00Z',
    authenticatedAt: '2026-06-01T10:31:00Z',
    completedAt: '2026-06-01T10:50:00Z',
    status: 'completed',
    reviewer: {
      principal: 'reviewer-1',
      credentialId: 'credential-reviewer',
      keyId: 'key-1',
    },
    author: { principal: 'author-1', credentialId: 'credential-author' },
    datasetRevision,
    taskKey: 'task-1',
    recordId: 'record-1',
    scopeFingerprint: hex('a'),
    packetSha256: issued.bindings.packetSha256,
    proposalSha256: issued.bindings.proposalSha256,
    evidenceIds: [...issued.bindings.evidenceIds],
    modelId: issued.bindings.modelId,
    configSha256: issued.bindings.configSha256,
    promptPolicySha256: issued.bindings.promptPolicySha256,
    schemaPolicySha256: issued.bindings.schemaPolicySha256,
    toolPolicySha256: issued.bindings.toolPolicySha256,
    providerId: issued.bindings.providerId,
    verdict: 'accept',
  };
  const records: Gate2Records = {
    kind: 'insights-reviewer-gate2-records',
    version: 1,
    trustPolicy: policy,
    services: [service],
    authorizations: [authorization],
    runs: [run],
  };
  return {
    policy,
    enrollment,
    request,
    authority,
    issued,
    service,
    authorization,
    run,
    records,
    expectation: { datasetRevision, now },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function authorize(f: Gate2Fixture) {
  return authorizeReviewerDecision(
    f.issued.envelope.payload,
    f.records,
    f.expectation,
  );
}

describe('reviewer attestation Gate 2', () => {
  test('authorizes only matching enrolled reviewer, scope and run evidence', () => {
    const f = fixture();
    expect(validateGate2Records(f.records)).toEqual(f.records);
    expect(authorize(f)).toEqual({
      status: 'authorized',
      reasons: [],
      authorizationId: 'authorization-1',
      runId: 'run-1',
      reviewerPrincipal: 'reviewer-1',
      authorPrincipal: 'author-1',
    });
  });

  test('defers when a trusted record is missing', () => {
    for (const mutate of [
      (f: Gate2Fixture) => {
        f.records.runs = [];
      },
      (f: Gate2Fixture) => {
        f.records.authorizations = [];
      },
      (f: Gate2Fixture) => {
        f.records.services = [];
      },
      (f: Gate2Fixture) => {
        f.records.trustPolicy = {
          kind: 'insights-reviewer-trust-policy',
          version: 1,
          enrollments: [],
        };
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(authorize(f).status).toBe('deferred');
    }
  });

  test('defers when more than one run matches the statement', () => {
    const f = fixture();
    f.records.runs.push({
      ...clone(f.run),
      runId: 'run-2',
      invocationId: 'invocation-2',
    });
    expect(authorize(f).status).toBe('deferred');
  });

  test('defers on shared or ambiguous author/reviewer identity', () => {
    for (const mutate of [
      (f: Gate2Fixture) => {
        f.run.author.principal = 'reviewer-1';
      },
      (f: Gate2Fixture) => {
        f.run.author.credentialId = 'credential-reviewer';
      },
      (f: Gate2Fixture) => {
        f.run.author.credentialId = 'credential-service';
      },
      (f: Gate2Fixture) => {
        f.run.reviewer.credentialId = 'credential-service';
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(authorize(f).status).toBe('deferred');
    }

    const f = fixture();
    const authorKeys = keyMaterial();
    f.records.trustPolicy.enrollments.push(
      enrollmentFor(
        'author-1',
        'credential-author-reviewer',
        'author-key',
        authorKeys.publicKeyPem,
      ),
    );
    expect(authorize(f).status).toBe('deferred');
  });

  test('defers on out-of-scope task or dataset', () => {
    for (const mutate of [
      (f: Gate2Fixture) => {
        f.records.authorizations[0]!.taskKeys = ['task-2'];
      },
      (f: Gate2Fixture) => {
        f.records.authorizations[0]!.datasetRevision = 'b'.repeat(40);
      },
      (f: Gate2Fixture) => {
        f.expectation.datasetRevision = 'b'.repeat(40);
      },
      (f: Gate2Fixture) => {
        f.records.trustPolicy.enrollments[0]!.scopes[0]!.taskKeys = ['task-2'];
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(authorize(f).status).toBe('deferred');
    }
  });

  test('fails closed on revoked service, authorization or reviewer key', () => {
    for (const mutate of [
      (f: Gate2Fixture) => {
        f.records.services[0]!.revokedAt = now;
      },
      (f: Gate2Fixture) => {
        f.records.authorizations[0]!.revokedAt = now;
      },
      (f: Gate2Fixture) => {
        f.records.trustPolicy.enrollments[0]!.revocation = {
          revokedAt: now,
          reason: 'suspected compromise',
          approver: 'operator-2',
        };
      },
      (f: Gate2Fixture) => {
        f.records.trustPolicy.enrollments[0]!.revocation = {
          revokedAt: '2027-12-31T00:00:00Z',
          reason: 'scheduled revocation',
          approver: 'operator-2',
        };
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(authorize(f).status).toBe('deferred');
    }
  });

  test('defers on digest, verdict, timing and credential mismatches', () => {
    for (const mutate of [
      (f: Gate2Fixture) => {
        f.run.proposalSha256 = hex('b');
      },
      (f: Gate2Fixture) => {
        f.run.verdict = 'reject';
      },
      (f: Gate2Fixture) => {
        f.run.status = 'failed';
      },
      (f: Gate2Fixture) => {
        f.run.completedAt = now;
      },
      (f: Gate2Fixture) => {
        f.run.serviceCredentialId = 'credential-other-service';
      },
      (f: Gate2Fixture) => {
        f.records.authorizations[0]!.reviewer.credentialId =
          'credential-other-reviewer';
      },
      (f: Gate2Fixture) => {
        f.records.trustPolicy.enrollments[0]!.credentialId =
          'credential-other-reviewer';
      },
    ]) {
      const f = fixture();
      mutate(f);
      expect(authorize(f).status).toBe('deferred');
    }

    const f = fixture();
    const statement = clone(f.issued.envelope.payload);
    statement.verdict = 'reject';
    expect(
      authorizeReviewerDecision(statement, f.records, f.expectation).status,
    ).toBe('deferred');

    const replayed = clone(f.issued.envelope.payload);
    replayed.packetSha256 = hex('b');
    expect(
      authorizeReviewerDecision(replayed, f.records, f.expectation).status,
    ).toBe('deferred');
  });

  test('unsigned or self-asserted claims never authorize', () => {
    const f = fixture();
    expect(
      authorizeReviewerDecision(
        {
          principal: 'reviewer-1',
          taskKey: 'task-1',
          recordId: 'record-1',
          scopeFingerprint: hex('a'),
          verdict: 'accept',
        },
        f.records,
        f.expectation,
      ).status,
    ).toBe('deferred');
    expect(
      authorizeReviewerDecision(
        { ...f.issued.envelope.payload, signature: '' },
        f.records,
        f.expectation,
      ).status,
    ).toBe('deferred');
    expect(
      authorizeReviewerDecision(
        { ...f.issued.envelope.payload, principal: 'reviewer-2' },
        f.records,
        f.expectation,
      ).status,
    ).toBe('deferred');
  });

  test('malformed trusted records defer instead of authorizing', () => {
    const f = fixture();
    const records = clone(f.records);
    (records.services[0] as Gate2ServiceRecord & { extra?: boolean }).extra =
      true;
    expect(
      authorizeReviewerDecision(
        f.issued.envelope.payload,
        records,
        f.expectation,
      ).status,
    ).toBe('deferred');
    expect(() => validateGate2Records(records)).toThrow();
  });
});
