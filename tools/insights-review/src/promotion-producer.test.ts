import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { sha256Hex } from './paths';
import {
  promotionRelevantInputFingerprint,
  verifyPromotionReportEnvelope,
} from './promotion-report';
import type {
  PromotionCurrentState,
  PromotionReport,
  PromotionValidationResult,
} from './promotion-report';
import {
  producePromotionReportEnvelope,
  PromotionProducerError,
} from './promotion-producer';
import type {
  PromotionCandidateInput,
  PromotionProducerOptions,
  PromotionProducerResolver,
  PromotionReviewEngineAdapter,
  PromotionValidatorAdapter,
} from './promotion-producer';
import { OMP_EXECUTION_BLOCKED } from './provider/omp';

const CANDIDATE = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MOVED = 'c'.repeat(40);
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const CREATED = '2026-12-03T00:00:00.000Z';
const EXPIRES = '2026-12-04T00:00:00.000Z';
const SIGNER_ID = 'producer:insights-review';

const TARGET = {
  repository: 'aidan/patches',
  candidateBranch: 'dev',
  baseBranch: 'main',
  channel: 'stable',
} as const;

const METADATA_PATH = 'patches-list.json';
const BUNDLE_PATH = 'patches-bundle.json';
const PROMPT_PATH = 'prompts/analyst.md';
const SCHEMA_PATH = 'insights/schema/contract.schema.json';
const MODEL_CONFIG_PATH = 'tools/insights-review/config/model.json';
const POLICY_PATH = 'insights/policy/enforcement.json';
const SOURCE_A = 'patches/src/main/kotlin/App.kt';
const SOURCE_B = 'patches/src/main/kotlin/Util.kt';
const BINDING_PATH = 'tools/insights-review/target-binding.json';

const CONTENT: Record<string, string> = {
  [METADATA_PATH]: '{"version":"2026.12.1","patches":[]}\n',
  [BUNDLE_PATH]: '{"bundle":"2026.12.1"}\n',
  [PROMPT_PATH]: 'prompt-policy-v1\n',
  [SCHEMA_PATH]: '{"schema":"insights"}\n',
  [MODEL_CONFIG_PATH]: '{"model":"omp-default"}\n',
  [POLICY_PATH]: '{"enforcement":"strict"}\n',
  [SOURCE_A]: 'class App\n',
  [SOURCE_B]: 'object Util\n',
  [BINDING_PATH]:
    '{"repository":"aidan/patches","candidateBranch":"dev","baseBranch":"main","channel":"stable"}\n',
};

const INPUTS: PromotionCandidateInput[] = [
  {
    path: METADATA_PATH,
    kind: 'compiled-metadata',
    sha256: sha256Hex(CONTENT[METADATA_PATH]!),
  },
  {
    path: BUNDLE_PATH,
    kind: 'bundle',
    sha256: sha256Hex(CONTENT[BUNDLE_PATH]!),
  },
  {
    path: PROMPT_PATH,
    kind: 'prompt',
    sha256: sha256Hex(CONTENT[PROMPT_PATH]!),
  },
  {
    path: SCHEMA_PATH,
    kind: 'schema',
    sha256: sha256Hex(CONTENT[SCHEMA_PATH]!),
  },
  {
    path: MODEL_CONFIG_PATH,
    kind: 'model-config',
    sha256: sha256Hex(CONTENT[MODEL_CONFIG_PATH]!),
  },
  {
    path: POLICY_PATH,
    kind: 'policy',
    sha256: sha256Hex(CONTENT[POLICY_PATH]!),
  },
  {
    path: SOURCE_A,
    kind: 'source',
    sha256: sha256Hex(CONTENT[SOURCE_A]!),
  },
  {
    path: SOURCE_B,
    kind: 'source',
    sha256: sha256Hex(CONTENT[SOURCE_B]!),
  },
];

const SOURCE_INPUTS = INPUTS.filter((input) => input.kind === 'source').map(
  (input) => ({
    path: input.path,
    kind: input.kind,
    sha256: input.sha256,
  }),
);
const CLOSURE_FINGERPRINT = promotionRelevantInputFingerprint(SOURCE_INPUTS);

interface ResolverOptions {
  readonly bytes?: Record<string, string>;
  readonly candidateShas?: readonly string[];
  readonly baseSha?: string;
}

function makeResolver(
  options: ResolverOptions = {},
): PromotionProducerResolver {
  const bytes = { ...CONTENT, ...options.bytes };
  const candidateShas = options.candidateShas ?? [CANDIDATE];
  let candidateResolutions = 0;
  return {
    repository: TARGET.repository,
    resolveBranch(branch) {
      if (branch === TARGET.candidateBranch) {
        const index = Math.min(candidateResolutions, candidateShas.length - 1);
        candidateResolutions += 1;
        return candidateShas[index]!;
      }
      return options.baseSha ?? BASE;
    },
    readBlob(revision, path) {
      if (revision !== CANDIDATE && revision !== BASE)
        throw new Error(`unknown revision ${revision}`);
      const content = bytes[path];
      if (content === undefined) throw new Error(`missing blob ${path}`);
      return new TextEncoder().encode(content);
    },
  };
}

function validator(
  overrides: Partial<PromotionValidationResult> = {},
  version = 'validator-1',
  digest = sha256Hex('validator-implementation'),
): PromotionValidatorAdapter {
  return {
    version,
    digest,
    validate(input) {
      return {
        status: 'passed',
        validatorVersion: version,
        validatorDigest: digest,
        resultDigest: sha256Hex(`validation:${input.candidateRevision}`),
        ...overrides,
      };
    },
  };
}

function reviewEngine(
  overrides: {
    readonly provider?: {
      readonly kind: 'omp' | 'fake' | 'other';
      readonly production: boolean;
      readonly identityDigest: string;
    };
    readonly evidenceDigest?: string;
    readonly research?: {
      readonly status: 'completed' | 'blocked' | 'error';
      readonly agent: string;
      readonly result: string;
      readonly verdictRefs: readonly {
        readonly id: string;
        readonly digest: string;
      }[];
    };
  } = {},
  version = 'review-engine-1',
  digest = sha256Hex('review-engine-implementation'),
): PromotionReviewEngineAdapter {
  return {
    version,
    digest,
    review() {
      return {
        provider: overrides.provider ?? {
          kind: 'fake',
          production: false,
          identityDigest: sha256Hex('fake-provider-identity'),
        },
        evidenceDigest:
          overrides.evidenceDigest ?? sha256Hex('evidence-packet'),
        research: overrides.research ?? {
          status: 'completed',
          agent: 'fake:analyst',
          result: 'No blocking research findings.',
          verdictRefs: [],
        },
      };
    },
  };
}

const SIGNING_KEYS = (() => {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: pair.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
    publicKeyPem: pair.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString(),
  };
})();

function options(
  overrides: Partial<PromotionProducerOptions> = {},
): PromotionProducerOptions {
  return {
    target: { ...TARGET },
    resolver: makeResolver(),
    candidateInputs: INPUTS,
    metadataPath: METADATA_PATH,
    bundle: { version: '2026.12.1', path: BUNDLE_PATH },
    targetBinding: {
      path: BINDING_PATH,
      sha256: sha256Hex(CONTENT[BINDING_PATH]!),
    },
    sourceClosure: {
      paths: [SOURCE_A, SOURCE_B],
      fingerprint: CLOSURE_FINGERPRINT,
      provenance: 'trusted-read-only-resolver',
    },
    validator: validator(),
    reviewEngine: reviewEngine(),
    signer: {
      signerId: SIGNER_ID,
      privateKeyPem: SIGNING_KEYS.privateKeyPem,
    },
    clock: { nowMs: () => NOW },
    createdAtIso: CREATED,
    expiresAtIso: EXPIRES,
    intendedUse: 'controlled-test',
    ...overrides,
  };
}

function currentState(report: PromotionReport): PromotionCurrentState {
  return {
    target: report.target,
    candidateRevision: report.candidateRevision,
    baseRevision: report.baseRevision,
    intendedUse: report.intendedUse,
    reviewProvider: report.reviewProvider,
    relevantInputFingerprint: report.relevantInputFingerprint,
    reviewedRelevantInputFingerprint: report.reviewedRelevantInputFingerprint,
    metadataSha256: report.metadata.sha256,
    bundleVersion: report.bundle.version,
    bundleSha256: report.bundle.sha256,
    targetFingerprint: report.targetFingerprint,
    sourceClosureFingerprint: report.sourceClosure.fingerprint,
  };
}

async function producerError(
  promise: Promise<unknown>,
): Promise<PromotionProducerError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PromotionProducerError);
    return error as PromotionProducerError;
  }
  throw new Error('expected the producer to fail closed');
}

describe('trusted promotion producer', () => {
  test('derives every identity from pinned bytes and signs a non-approvable controlled envelope', async () => {
    const envelope = await producePromotionReportEnvelope(options());
    const report = envelope.report;

    expect(report.status).toBe('current');
    expect(report.statusReason).toBe('CURRENT');
    expect(report.intendedUse).toBe('controlled-test');
    expect(report.reviewProvider).toEqual({
      kind: 'fake',
      production: false,
      identityDigest: sha256Hex('fake-provider-identity'),
    });
    expect(report.candidateRevision).toBe(CANDIDATE);
    expect(report.baseRevision).toBe(BASE);
    expect(envelope.signature.signerId).toBe(SIGNER_ID);

    for (const input of report.relevantInputs) {
      expect(input.sha256).toBe(sha256Hex(CONTENT[input.path]!));
    }
    expect(report.metadata).toEqual({
      path: METADATA_PATH,
      sha256: sha256Hex(CONTENT[METADATA_PATH]!),
    });
    expect(report.bundle).toEqual({
      version: '2026.12.1',
      sha256: sha256Hex(CONTENT[BUNDLE_PATH]!),
    });
    expect(report.targetFingerprint).toBe(sha256Hex(CONTENT[BINDING_PATH]!));
    expect(report.promptPolicyDigest).toBe(sha256Hex(CONTENT[PROMPT_PATH]!));
    expect(report.schemaPolicyDigest).toBe(sha256Hex(CONTENT[SCHEMA_PATH]!));
    expect(report.modelConfigDigest).toBe(
      sha256Hex(CONTENT[MODEL_CONFIG_PATH]!),
    );
    expect(report.enforcementPolicyDigest).toBe(
      sha256Hex(CONTENT[POLICY_PATH]!),
    );
    expect(report.evidenceDigest).toBe(sha256Hex('evidence-packet'));
    expect(report.engine).toEqual({
      version: 'review-engine-1',
      digest: sha256Hex('review-engine-implementation'),
    });
    expect(report.sourceClosure).toEqual({
      revision: CANDIDATE,
      fingerprint: CLOSURE_FINGERPRINT,
      completeness: 'unverified',
    });
    expect(report.research.resultSha256).toBe(
      sha256Hex('No blocking research findings.'),
    );
    expect(report.provenance).toEqual({
      inputs: 'caller-supplied-unauthenticated',
      research: 'agent-advisory-unattested',
      approval: 'separate-human-authorization-required',
      completeness: 'unverified',
    });
    expect(report.relevantInputFingerprint).toBe(
      promotionRelevantInputFingerprint(report.relevantInputs),
    );

    const verification = verifyPromotionReportEnvelope(envelope, {
      nowMs: NOW,
      current: currentState(report),
      enrollment: {
        signers: [
          {
            signerId: SIGNER_ID,
            publicKeyPem: SIGNING_KEYS.publicKeyPem,
            targets: [report.target],
          },
        ],
        revokedSignerIds: [],
      },
    });
    expect(verification.ok).toBe(false);
    expect(verification.status).toBe('invalid');
    expect(verification.signatureVerified).toBe(true);
    expect(verification.authorizes).toBe(false);
    expect(verification.reasons).toContain(
      'PROMOTION_REPORT_CONTROLLED_TEST_NOT_APPROVABLE',
    );
    expect(verification.reasons).toContain(
      'PROMOTION_REVIEW_PROVIDER_NOT_APPROVABLE',
    );
  });

  test('rejects git bytes that do not match the pinned candidate digest', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          resolver: makeResolver({
            bytes: { [SOURCE_A]: 'class Tampered\n' },
          }),
        }),
      ),
    );
    expect(error.code).toBe('CANDIDATE_INPUT_MISMATCH');
  });

  test('rejects candidate ref movement discovered before completion', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          resolver: makeResolver({ candidateShas: [CANDIDATE, MOVED] }),
        }),
      ),
    );
    expect(error.code).toBe('REF_MOVED');
  });

  test('refuses a fake provider when the report is intended for real approval', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(options({ intendedUse: 'real-approval' })),
    );
    expect(error.code).toBe('FAKE_PROVIDER_FOR_REAL_APPROVAL');
  });

  test('keeps an adapter-declared OMP identity non-approvable under controlled use', async () => {
    const envelope = await producePromotionReportEnvelope(
      options({
        intendedUse: 'controlled-test',
        reviewEngine: reviewEngine({
          provider: {
            kind: 'omp',
            production: true,
            identityDigest: sha256Hex('omp-identity'),
          },
          research: {
            status: 'completed',
            agent: 'omp:analyst',
            result: 'Advisory finding; no attestation exists.',
            verdictRefs: [],
          },
        }),
      }),
    );
    expect(envelope.report.intendedUse).toBe('controlled-test');
    expect(envelope.report.reviewProvider).toEqual({
      kind: 'omp',
      production: true,
      identityDigest: sha256Hex('omp-identity'),
    });
    expect(envelope.report.research.agent).toBe('omp:analyst');
    expect(envelope.report.provenance.research).toBe(
      'agent-advisory-unattested',
    );

    const verification = verifyPromotionReportEnvelope(envelope, {
      nowMs: NOW,
      current: currentState(envelope.report),
      enrollment: {
        signers: [
          {
            signerId: SIGNER_ID,
            publicKeyPem: SIGNING_KEYS.publicKeyPem,
            targets: [envelope.report.target],
          },
        ],
        revokedSignerIds: [],
      },
    });
    expect(verification.ok).toBe(false);
    expect(verification.status).toBe('invalid');
    expect(verification.signatureVerified).toBe(true);
    expect(verification.reasons).toContain(
      'PROMOTION_REPORT_CONTROLLED_TEST_NOT_APPROVABLE',
    );
  });

  test('requires a sha256 provider identity digest from the adapter', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          reviewEngine: reviewEngine({
            provider: { kind: 'fake', production: false, identityDigest: '' },
          }),
        }),
      ),
    );
    expect(error.code).toBe('REVIEW_FAILED');
  });

  test('rejects missing or invalid intended-use values at runtime', async () => {
    const missing = await producerError(
      producePromotionReportEnvelope(options({ intendedUse: undefined })),
    );
    expect(missing.code).toBe('INVALID_OPTIONS');

    const invalid = await producerError(
      producePromotionReportEnvelope(
        options({
          intendedUse:
            'bogus' as unknown as PromotionProducerOptions['intendedUse'],
        }),
      ),
    );
    expect(invalid.code).toBe('INVALID_OPTIONS');
  });

  test('rejects an unavailable build identity', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          candidateInputs: INPUTS.filter((input) => input.path !== BUNDLE_PATH),
        }),
      ),
    );
    expect(error.code).toBe('BUILD_IDENTITY_UNAVAILABLE');
  });

  test('rejects an incomplete source closure', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          sourceClosure: {
            paths: [SOURCE_A],
            fingerprint: CLOSURE_FINGERPRINT,
            provenance: 'trusted-read-only-resolver',
          },
        }),
      ),
    );
    expect(error.code).toBe('SOURCE_CLOSURE_INCOMPLETE');
  });

  test('rejects a stale source-closure fingerprint', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          sourceClosure: {
            paths: [SOURCE_A, SOURCE_B],
            fingerprint: sha256Hex('stale-closure'),
            provenance: 'trusted-read-only-resolver',
          },
        }),
      ),
    );
    expect(error.code).toBe('SOURCE_CLOSURE_MISMATCH');
  });

  test('rejects an unknown closure provenance', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          sourceClosure: {
            paths: [SOURCE_A, SOURCE_B],
            fingerprint: CLOSURE_FINGERPRINT,
            provenance: 'caller-asserted' as 'trusted-read-only-resolver',
          },
        }),
      ),
    );
    expect(error.code).toBe('SOURCE_CLOSURE_INCOMPLETE');
  });

  test('propagates OMP_EXECUTION_BLOCKED without building a report', async () => {
    const blocked: PromotionReviewEngineAdapter = {
      version: 'review-engine-1',
      digest: sha256Hex('review-engine-implementation'),
      review() {
        throw new Error(OMP_EXECUTION_BLOCKED);
      },
    };
    const error = await producerError(
      producePromotionReportEnvelope(options({ reviewEngine: blocked })),
    );
    expect(error.code).toBe('OMP_EXECUTION_BLOCKED');
    expect(error.message).toBe(OMP_EXECUTION_BLOCKED);
  });

  test('rejects a blocked research result that propagates the OMP block', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(
        options({
          reviewEngine: reviewEngine({
            research: {
              status: 'blocked',
              agent: 'omp:analyst',
              result: OMP_EXECUTION_BLOCKED,
              verdictRefs: [],
            },
          }),
        }),
      ),
    );
    expect(error.code).toBe('OMP_EXECUTION_BLOCKED');
  });

  test('fails closed on validation failure, missing evidence and stale bindings', async () => {
    const failedValidation = await producerError(
      producePromotionReportEnvelope(
        options({ validator: validator({ status: 'failed' }) }),
      ),
    );
    expect(failedValidation.code).toBe('VALIDATION_FAILED');

    const missingEvidence = await producerError(
      producePromotionReportEnvelope(
        options({ reviewEngine: reviewEngine({ evidenceDigest: '' }) }),
      ),
    );
    expect(missingEvidence.code).toBe('EVIDENCE_MISSING');

    const staleBinding = await producerError(
      producePromotionReportEnvelope(
        options({ expectedRelevantInputFingerprint: sha256Hex('stale') }),
      ),
    );
    expect(staleBinding.code).toBe('STALE_FINGERPRINT');
  });

  test('fails closed when the dedicated producer signer is unavailable', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(options({ signer: undefined })),
    );
    expect(error.code).toBe('SIGNER_UNAVAILABLE');
  });
});
