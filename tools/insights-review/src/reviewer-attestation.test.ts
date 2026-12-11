import { describe, expect, test } from 'bun:test';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { sha256Hex } from './paths';
import { canonicalJson } from './publisher';
import {
  buildReviewerAttestationManifest,
  signReviewerAttestation,
  verifyReviewerAttestation,
} from './reviewer-attestation';
import type {
  FinalizedReviewReport,
  ReviewerAttestation,
  ReviewerAttestationManifest,
} from './reviewer-attestation';

const SIGNED_AT = '2026-12-09T12:34:56.000Z';
const REVIEWER_ID = 'ihatenodejs';

function keyPair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function reports(): FinalizedReviewReport[] {
  return [
    {
      role: 'extractor',
      selector: 'commandcode/tencent/hy4:medium',
      path: '/tmp/benchmark-report-00-extractor-tencent-hy4.json',
      reportBytes: '{"report":"extractor"}',
      verdict: 'passed',
      accuracy: 1,
    },
    {
      role: 'analyst',
      selector: 'commandcode/tencent/hy4:medium',
      path: '/tmp/benchmark-report-01-analyst-tencent-hy4.json',
      reportBytes: '{"report":"analyst"}',
      verdict: 'passed',
      accuracy: 0.9,
    },
  ];
}

function manifestFor(publicPem: string): ReviewerAttestationManifest {
  return buildReviewerAttestationManifest({
    datasetCommit: 'a'.repeat(40),
    promptPolicyDigest: 'b'.repeat(64),
    reports: reports(),
    reviewerId: REVIEWER_ID,
    reviewerPublicKeySha256: sha256Hex(publicPem),
    signedAtIso: SIGNED_AT,
  });
}

describe('reviewer attestation', () => {
  test('signs and verifies the exact canonical manifest', () => {
    const { privatePem, publicPem } = keyPair();
    const attestation = signReviewerAttestation(
      manifestFor(publicPem),
      privatePem,
    );
    const verification = verifyReviewerAttestation(attestation, publicPem);
    expect(verification).toEqual({ ok: true, reasons: [] });
    expect(attestation.reports.map((report) => report.sha256)).toEqual(
      reports().map((report) => sha256Hex(report.reportBytes)),
    );
  });

  test('rejects a tampered signature', () => {
    const { privatePem, publicPem } = keyPair();
    const attestation = signReviewerAttestation(
      manifestFor(publicPem),
      privatePem,
    );
    const tampered = {
      ...attestation,
      signature: `${attestation.signature.slice(0, -4)}AAAA`,
    };
    const verification = verifyReviewerAttestation(tampered, publicPem);
    expect(verification.ok).toBe(false);
    expect(verification.reasons).toContain(
      'REVIEWER_ATTESTATION_SIGNATURE_INVALID',
    );
  });

  test('rejects a tampered report digest', () => {
    const { privatePem, publicPem } = keyPair();
    const attestation = signReviewerAttestation(
      manifestFor(publicPem),
      privatePem,
    );
    const tampered = {
      ...attestation,
      reports: [
        { ...attestation.reports[0]!, sha256: 'f'.repeat(64) },
        attestation.reports[1]!,
      ],
    };
    const verification = verifyReviewerAttestation(tampered, publicPem);
    expect(verification.ok).toBe(false);
    expect(verification.reasons).toContain(
      'REVIEWER_ATTESTATION_SIGNATURE_INVALID',
    );
  });

  test('rejects a different public key', () => {
    const signer = keyPair();
    const other = keyPair();
    const attestation = signReviewerAttestation(
      manifestFor(signer.publicPem),
      signer.privatePem,
    );
    const verification = verifyReviewerAttestation(
      attestation,
      other.publicPem,
    );
    expect(verification.ok).toBe(false);
    expect(verification.reasons).toContain(
      'REVIEWER_ATTESTATION_PUBLIC_KEY_MISMATCH',
    );
  });

  test('rejects a signed decision other than accept', () => {
    const { privatePem, publicPem } = keyPair();
    const { signature: _signature, ...manifest } = signReviewerAttestation(
      manifestFor(publicPem),
      privatePem,
    );
    const rejected = { ...manifest, decision: 'reject' };
    const signature = sign(
      null,
      Buffer.from(canonicalJson(rejected), 'utf8'),
      createPrivateKey(privatePem),
    ).toString('base64');
    const verification = verifyReviewerAttestation(
      { ...rejected, signature } as unknown as ReviewerAttestation,
      publicPem,
    );
    expect(verification.ok).toBe(false);
    expect(verification.reasons).toContain(
      'REVIEWER_ATTESTATION_DECISION_INVALID',
    );
  });
});
