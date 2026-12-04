import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson } from './publisher';
import { PROMOTION_BUILD_ATTESTATION_DOMAIN } from './promotion-build';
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
  test('passes only selected, verified base and candidate evidence to the adapter', async () => {
    const registry = 'insights/registry/providers.json';
    const candidateRegistry = '{"candidate":true}';
    const baseContents: Record<string, string> = {
      [SOURCE_A]: 'class OldApp\n',
      [registry]: '{"base":true}',
    };
    const resolver = makeResolver({ bytes: { [registry]: candidateRegistry } });
    const readCandidate = resolver.readBlob.bind(resolver);
    const baseResolver: PromotionProducerResolver = {
      ...resolver,
      readBlob(revision, path) {
        if (revision === BASE && path in baseContents)
          return new TextEncoder().encode(baseContents[path]!);
        return readCandidate(revision, path);
      },
    };
    const pins = [SOURCE_A, registry].map((path) => ({
      path,
      baseRevision: BASE,
      base: {
        status: 'present' as const,
        sha256: sha256Hex(baseContents[path]!),
      },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(
        path === registry ? candidateRegistry : CONTENT[path]!,
      ),
    }));
    let called = false;
    const engine = reviewEngine();
    await producePromotionReportEnvelope(
      options({
        resolver: baseResolver,
        candidateInputs: [
          ...INPUTS,
          {
            path: registry,
            kind: 'registry',
            sha256: sha256Hex(candidateRegistry),
          },
        ],
        reviewEvidence: pins,
        reviewEngine: {
          ...engine,
          review(input) {
            called = true;
            expect(
              input.evidence.map((entry) => ({
                path: entry.path,
                base:
                  entry.base.status === 'present'
                    ? new TextDecoder().decode(entry.base.bytes)
                    : 'absent',
                candidate: new TextDecoder().decode(entry.candidate.bytes),
              })),
            ).toEqual([
              {
                path: SOURCE_A,
                base: baseContents[SOURCE_A]!,
                candidate: CONTENT[SOURCE_A]!,
              },
              {
                path: registry,
                base: baseContents[registry]!,
                candidate: candidateRegistry,
              },
            ]);
            expect(input.sourceClosure.completeness).toBe('unverified');
            return engine.review(input);
          },
        },
      }),
    );
    expect(called).toBe(true);
  });

  test('bounds selected candidate and base bytes, including trusted resolver returns', async () => {
    const limit = 2 * 1024 * 1024;
    const candidate = Buffer.from('candidate');
    const base = Buffer.alloc(limit - candidate.length, 97);
    const sourceInputs = INPUTS.map((input) =>
      input.path === SOURCE_A
        ? { ...input, sha256: sha256Hex(candidate) }
        : input,
    );
    const pin = {
      path: SOURCE_A,
      baseRevision: BASE,
      base: { status: 'present' as const, sha256: sha256Hex(base) },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(candidate),
    };
    const ordinary = makeResolver();
    const requests: number[] = [];
    let oversized = false;
    const resolver: PromotionProducerResolver = {
      ...ordinary,
      readBlobBounded(revision, path, maxBytes) {
        requests.push(maxBytes);
        if (path !== SOURCE_A) throw new Error('unexpected bounded read');
        return revision === BASE && oversized
          ? Buffer.alloc(base.length + 1)
          : revision === BASE
            ? base
            : candidate;
      },
    };
    const engine = reviewEngine();
    let calls = 0;
    const settings = options({
      resolver,
      candidateInputs: sourceInputs,
      sourceClosure: {
        paths: [SOURCE_A, SOURCE_B],
        fingerprint: promotionRelevantInputFingerprint(
          sourceInputs.filter((input) => input.kind === 'source'),
        ),
        provenance: 'trusted-read-only-resolver',
      },
      reviewEvidence: [pin],
      reviewEngine: {
        ...engine,
        review(input) {
          calls++;
          expect(input.evidence[0]!.base.status).toBe('present');
          return engine.review(input);
        },
      },
    });
    await producePromotionReportEnvelope(settings);
    expect(requests).toEqual([limit, limit - candidate.length]);
    oversized = true;
    await expect(
      producePromotionReportEnvelope(settings),
    ).rejects.toMatchObject({
      code: 'INVALID_OPTIONS',
    });
    expect(calls).toBe(1);

    const fallback = {
      ...ordinary,
      readBlob(revision: string, path: string) {
        if (path === SOURCE_A)
          return revision === BASE ? Buffer.alloc(limit) : candidate;
        return ordinary.readBlob(revision, path);
      },
    };
    await expect(
      producePromotionReportEnvelope({ ...settings, resolver: fallback }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(calls).toBe(1);
    await expect(
      producePromotionReportEnvelope({
        ...settings,
        resolver: {
          ...ordinary,
          readBlobBounded: () => Buffer.alloc(limit + 1),
        },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_OPTIONS' });
    expect(calls).toBe(1);
  });

  test('rejects wrong revisions, altered or missing base evidence before review', async () => {
    const pin = {
      path: SOURCE_A,
      baseRevision: BASE,
      base: {
        status: 'present' as const,
        sha256: sha256Hex(CONTENT[SOURCE_A]!),
      },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(CONTENT[SOURCE_A]!),
    };
    const engine = reviewEngine();
    let calls = 0;
    const review = {
      ...engine,
      review(input: Parameters<typeof engine.review>[0]) {
        calls++;
        return engine.review(input);
      },
    };
    for (const altered of [
      { ...pin, baseRevision: MOVED },
      { ...pin, candidateRevision: MOVED },
      {
        ...pin,
        base: { status: 'present' as const, sha256: sha256Hex('altered') },
      },
      { ...pin, candidateSha256: sha256Hex('altered') },
    ]) {
      await expect(
        producePromotionReportEnvelope(
          options({ reviewEvidence: [altered], reviewEngine: review }),
        ),
      ).rejects.toBeInstanceOf(PromotionProducerError);
    }
    const resolver = makeResolver();
    await expect(
      producePromotionReportEnvelope(
        options({
          resolver: {
            ...resolver,
            readBlob(revision, path) {
              if (revision === BASE && path === SOURCE_A)
                throw new Error('missing');
              return resolver.readBlob(revision, path);
            },
          },
          reviewEvidence: [pin],
          reviewEngine: review,
        }),
      ),
    ).rejects.toBeInstanceOf(PromotionProducerError);
    expect(calls).toBe(0);
  });
  test('rejects unsafe or independently mismatched dataset roots before review', async () => {
    const pin = {
      path: SOURCE_A,
      baseRevision: BASE,
      base: {
        status: 'present' as const,
        sha256: sha256Hex(CONTENT[SOURCE_A]!),
      },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(CONTENT[SOURCE_A]!),
    };
    const engine = reviewEngine();
    let called = false;
    for (const datasetPath of [
      '../insights',
      '/insights',
      'insights/../other',
      'insights//other',
      'other',
    ]) {
      await expect(
        producePromotionReportEnvelope(
          options({
            datasetPath,
            reviewEvidence: [pin],
            reviewEngine: {
              ...engine,
              review(input) {
                called = true;
                return engine.review(input);
              },
            },
          }),
        ),
      ).rejects.toBeInstanceOf(PromotionProducerError);
    }
    expect(called).toBe(false);
  });

  test('requires independent proof of an added base path', async () => {
    const pin = {
      path: SOURCE_A,
      baseRevision: BASE,
      base: { status: 'absent' as const },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(CONTENT[SOURCE_A]!),
    };
    const engine = reviewEngine();
    let calls = 0;
    const review = {
      ...engine,
      review(input: Parameters<typeof engine.review>[0]) {
        calls++;
        expect(input.evidence[0]!.base).toEqual({
          status: 'absent',
          revision: BASE,
        });
        return engine.review(input);
      },
    };
    const resolver = makeResolver();
    for (const isAdded of [
      undefined,
      () => false,
      () => {
        throw new Error('missing tree');
      },
    ]) {
      await expect(
        producePromotionReportEnvelope(
          options({
            resolver: { ...resolver, isAdded },
            reviewEvidence: [pin],
            reviewEngine: review,
          }),
        ),
      ).rejects.toBeInstanceOf(PromotionProducerError);
    }
    await producePromotionReportEnvelope(
      options({
        resolver: { ...resolver, isAdded: () => true },
        reviewEvidence: [pin],
        reviewEngine: review,
      }),
    );
    expect(calls).toBe(1);
  });

  test('rejects prompt paths even if classified as research or source', async () => {
    const pin = {
      path: PROMPT_PATH,
      baseRevision: BASE,
      base: {
        status: 'present' as const,
        sha256: sha256Hex(CONTENT[PROMPT_PATH]!),
      },
      candidateRevision: CANDIDATE,
      candidateSha256: sha256Hex(CONTENT[PROMPT_PATH]!),
    };
    // Keep the required prompt policy while adding an unrelated prompt input.
    const extra = 'prompts/extra.md';
    const resolver = makeResolver({ bytes: { [extra]: 'prompt\n' } });
    for (const kind of ['research-delta', 'source'] as const) {
      const candidateInputs = [
        ...INPUTS,
        { path: extra, kind, sha256: sha256Hex('prompt\n') },
      ];
      const sources = candidateInputs.filter(
        (entry) => entry.kind === 'source',
      );
      await expect(
        producePromotionReportEnvelope(
          options({
            resolver,
            candidateInputs,
            sourceClosure: {
              paths: sources.map((entry) => entry.path),
              fingerprint: promotionRelevantInputFingerprint(sources),
              provenance: 'trusted-read-only-resolver',
            },
            reviewEvidence: [
              { ...pin, path: extra, candidateSha256: sha256Hex('prompt\n') },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(PromotionProducerError);
    }
  });

  test('rejects evidence exceeding the aggregate byte limit before review', async () => {
    const large = 'x'.repeat(1024 * 1024 + 1);
    const inputs = INPUTS.map((entry) =>
      entry.path === SOURCE_A ? { ...entry, sha256: sha256Hex(large) } : entry,
    );
    const sourceInputs = inputs.filter((entry) => entry.kind === 'source');
    const engine = reviewEngine();
    let called = false;
    await expect(
      producePromotionReportEnvelope(
        options({
          resolver: makeResolver({ bytes: { [SOURCE_A]: large } }),
          candidateInputs: inputs,
          sourceClosure: {
            paths: [SOURCE_A, SOURCE_B],
            fingerprint: promotionRelevantInputFingerprint(sourceInputs),
            provenance: 'trusted-read-only-resolver',
          },
          reviewEvidence: [
            {
              path: SOURCE_A,
              baseRevision: BASE,
              base: { status: 'present', sha256: sha256Hex(large) },
              candidateRevision: CANDIDATE,
              candidateSha256: sha256Hex(large),
            },
          ],
          reviewEngine: {
            ...engine,
            review(input) {
              called = true;
              return engine.review(input);
            },
          },
        }),
      ),
    ).rejects.toBeInstanceOf(PromotionProducerError);
    expect(called).toBe(false);
  });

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

  test('refuses a real-approval report without authenticated build artifacts', async () => {
    const error = await producerError(
      producePromotionReportEnvelope(options({ intendedUse: 'real-approval' })),
    );
    expect(error.code).toBe('BUILD_IDENTITY_UNAVAILABLE');
  });

  test('requires independently attested exact build bytes for real reports', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const metadataBytes = Buffer.from(CONTENT[METADATA_PATH]!);
    const bundleBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const targetBindingBytes = Buffer.from(
      canonicalJson({
        ...TARGET,
        metadataVersion: '2026.12.1',
        metadataSha256: sha256Hex(metadataBytes),
      }),
    );
    const bundlePath = 'build/patches.mpp';
    const statement = {
      schemaVersion: 1 as const,
      target: TARGET,
      candidateRevision: CANDIDATE,
      bundle: {
        path: bundlePath,
        version: '2026.12.1',
        sha256: sha256Hex(bundleBytes),
      },
      metadata: { path: METADATA_PATH, sha256: sha256Hex(metadataBytes) },
      targetBinding: {
        path: BINDING_PATH,
        sha256: sha256Hex(targetBindingBytes),
      },
    };
    const build = {
      enrollment: {
        target: TARGET,
        publicKeyPem: publicKey
          .export({ type: 'spki', format: 'pem' })
          .toString(),
      },
      statement,
      signatureBase64: sign(
        null,
        Buffer.from(
          PROMOTION_BUILD_ATTESTATION_DOMAIN + canonicalJson(statement),
        ),
        privateKey,
      ).toString('base64'),
      bundleBytes,
      metadataBytes,
      targetBindingBytes,
    };
    const fallback = makeResolver();
    const resolver: PromotionProducerResolver = {
      ...fallback,
      readBuildArtifacts: () => build,
      readBlob(revision, file) {
        if (file === bundlePath) return bundleBytes;
        if (file === METADATA_PATH) return metadataBytes;
        if (file === BINDING_PATH) return targetBindingBytes;
        return fallback.readBlob(revision, file);
      },
    };
    const inputs = INPUTS.map((entry) =>
      entry.path === BUNDLE_PATH
        ? { ...entry, path: bundlePath, sha256: sha256Hex(bundleBytes) }
        : entry,
    );
    const request = options({
      intendedUse: 'real-approval',
      resolver,
      candidateInputs: inputs,
      bundle: { path: bundlePath, version: '2026.12.1' },
      targetBinding: {
        path: BINDING_PATH,
        sha256: sha256Hex(targetBindingBytes),
      },
      reviewEngine: reviewEngine({
        provider: {
          kind: 'omp',
          production: true,
          identityDigest: sha256Hex('omp'),
        },
      }),
    });
    const envelope = await producePromotionReportEnvelope(request);
    expect(envelope.report.bundle.sha256).toBe(sha256Hex(bundleBytes));
    const fake = await producerError(
      producePromotionReportEnvelope({
        ...request,
        reviewEngine: reviewEngine(),
      }),
    );
    expect(fake.code).toBe('FAKE_PROVIDER_FOR_REAL_APPROVAL');
    const forged = await producerError(
      producePromotionReportEnvelope({
        ...request,
        resolver: {
          ...resolver,
          readBuildArtifacts: () => ({
            ...build,
            signatureBase64: Buffer.alloc(64).toString('base64'),
          }),
        },
      }),
    );
    expect(forged.code).toBe('BUILD_IDENTITY_UNAVAILABLE');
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
