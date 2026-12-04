import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertPromotionReportMatchesDerivedInputs,
  createGitPromotionProducerResolver,
  createPromotionValidatorAdapter,
  derivePromotionCandidateInputs,
  derivePromotionCurrentState,
  PROMOTION_VALIDATOR_VERSION,
  PromotionInputsError,
} from './promotion-inputs';
import type { PromotionInputDerivationOptions } from './promotion-inputs';
import { deriveTargetBindings } from './binding';
import { canonicalJson } from './canonical';
import { loadDataset } from './dataset';
import { FixtureRepo } from './git-fixtures';
import { parseMetadata } from './inventory';
import {
  PROMOTION_REPORT_SCHEMA_VERSION,
  buildPromotionReport,
  promotionRelevantInputFingerprint,
} from '../../tools/insights-review/src/promotion-report';
import { sha256Hex } from '../../tools/insights-review/src/paths';

const REPOSITORY = 'owner/repo';
const TARGET = {
  repository: REPOSITORY,
  candidateBranch: 'dev',
  baseBranch: 'main',
  channel: 'stable',
} as const;

const METADATA_PATH = 'patches-list.json';
const BUNDLE_PATH = 'patches-bundle.json';
const BINDING_PATH = 'tools/insights-review/target-binding.json';
const PROMPT_PATH = 'prompts/analyst.md';
const SCHEMA_PATH = 'insights/schema/contract.schema.json';
const MODEL_PATH = 'tools/insights-review/config/model.json';
const POLICY_PATH = 'insights/policy/enforcement.json';
const SOURCE_PATH = 'patches/src/main/kotlin/App.kt';
const SHARED_SOURCE_PATH = 'patches/src/main/kotlin/shared/Common.kt';
const RESEARCH_PATH = 'insights/methodology.md';

const roots: FixtureRepo[] = [];
afterEach(() => {
  for (const repo of roots.splice(0)) repo.close();
});

function fixture(name: string): FixtureRepo {
  const repo = FixtureRepo.create(name);
  roots.push(repo);
  return repo;
}

function entries(values: string[]) {
  return [...values].sort().map((value) => ({ value, description: value }));
}

function writeDataset(repo: FixtureRepo, metadata: string): void {
  const providers = canonicalJson({
    documentType: 'provider-registry',
    schemaVersion: 1,
    providers: [
      {
        id: 'example-provider',
        name: 'Example Provider',
        officialLinks: ['https://example.com/'],
        aliases: [{ type: 'provider', value: 'example' }],
        corporateRelationships: [],
      },
    ],
  });
  const implementations = canonicalJson({
    documentType: 'implementation-registry',
    schemaVersion: 1,
    implementations: [
      {
        id: 'firebase-performance',
        providerId: 'example-provider',
        ownership: 'provider',
        category: 'diagnostics',
        description: 'Fixture',
        aliases: [{ type: 'implementation', value: 'performance' }],
        signatureDigests: [],
      },
    ],
  });
  const taxonomy = canonicalJson({
    documentType: 'taxonomy',
    schemaVersion: 1,
    categories: entries([
      'analytics',
      'diagnostics',
      'advertising',
      'attribution',
      'identifiers',
      'marketing',
      'consent',
      'integrity',
      'other',
    ]),
    presence: entries([
      'documented',
      'static-detected',
      'runtime-observed',
      'not-detected-in-scope',
      'unknown',
    ]),
    coverage: entries(['targeted', 'partial', 'not-addressed', 'unknown']),
    verification: entries([
      'documented',
      'application-tested',
      'scoped-behavior-tested',
      'unknown',
    ]),
    evidenceKinds: entries([
      'documented-source',
      'git-history',
      'artifact-static',
      'artifact-dynamic',
      'device-observation',
      'patch-verification',
      'review-decision',
    ]),
  });
  repo.write('insights/registry/providers.json', providers);
  repo.write('insights/registry/implementations.json', implementations);
  repo.write('insights/registry/taxonomy.json', taxonomy);
  repo.write(
    POLICY_PATH,
    canonicalJson({
      kind: 'insights-enforcement-policy',
      policyVersion: 1,
      approvedBy: 'Fixture maintainer',
      approvedAt: '2026-01-01',
      approvalNote: 'Fixture policy for offline tests only.',
      baselineMetadataSha256: sha256Hex(metadata),
      baselineDocuments: {
        'registry/providers.json': sha256Hex(providers),
        'registry/implementations.json': sha256Hex(implementations),
        'registry/taxonomy.json': sha256Hex(taxonomy),
      },
      stages: { historical: 'warning', current: 'error', new: 'error' },
      exceptions: [],
    }),
  );
}

function seed(repo: FixtureRepo, version = '1.2.3'): void {
  const metadata = canonicalJson({ version, patches: [] });
  const bundle = canonicalJson({ version });
  repo.write(METADATA_PATH, metadata);
  repo.write(BUNDLE_PATH, bundle);
  writeDataset(repo, metadata);
  const binding = deriveTargetBindings(
    loadDataset(join(repo.path, 'insights')),
    parseMetadata(new TextEncoder().encode(metadata)),
    TARGET.channel,
    sha256Hex(metadata),
  );
  repo.write(
    BINDING_PATH,
    canonicalJson({
      repository: REPOSITORY,
      candidateBranch: TARGET.candidateBranch,
      baseBranch: TARGET.baseBranch,
      ...binding,
    }),
  );
  repo.write(PROMPT_PATH, 'prompt policy v1\n');
  repo.write(SCHEMA_PATH, '{"schema":"insights"}\n');
  repo.write(MODEL_PATH, '{"model":"omp-default"}\n');
  repo.write(SOURCE_PATH, 'class App\n');
  repo.write(SHARED_SOURCE_PATH, 'object Common\n');
}

function options(
  repo: FixtureRepo,
  overrides: Partial<PromotionInputDerivationOptions> = {},
): PromotionInputDerivationOptions {
  return {
    repositoryRoot: repo.path,
    target: { ...TARGET },
    metadataPath: METADATA_PATH,
    bundlePath: BUNDLE_PATH,
    targetBindingPath: BINDING_PATH,
    bundleVersion: '1.2.3',
    promptPath: PROMPT_PATH,
    schemaPath: SCHEMA_PATH,
    modelConfigPath: MODEL_PATH,
    policyPath: POLICY_PATH,
    source: {
      requiredPaths: [SOURCE_PATH],
      sharedDirectories: ['patches/src/main/kotlin/shared'],
    },
    expectedCandidateRevision: repo
      .git(['rev-parse', 'refs/heads/dev'])
      .toString('utf8')
      .trim(),
    expectedBaseRevision: repo
      .git(['rev-parse', 'refs/heads/main'])
      .toString('utf8')
      .trim(),
    ...overrides,
  };
}

function devCandidate(repo: FixtureRepo): { base: string; candidate: string } {
  const base = repo.commit('base');
  repo.branch('dev');
  repo.checkout('dev');
  repo.write(RESEARCH_PATH, '# Methodology\n\nFixture research delta.\n');
  repo.write(SOURCE_PATH, 'class App { /* candidate */ }\n');
  const candidate = repo.commit('candidate');
  return { base, candidate };
}

function inputError(run: () => unknown): PromotionInputsError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PromotionInputsError);
    return error as PromotionInputsError;
  }
  throw new Error('expected promotion input derivation to fail closed');
}

describe('trusted promotion candidate inputs', () => {
  test('pins every fixed, source, research and policy lookup at exact refs', () => {
    const repo = fixture('promotion-inputs');
    seed(repo);
    const { base, candidate } = devCandidate(repo);

    const result = derivePromotionCandidateInputs(options(repo));
    expect(result.candidateRevision).toBe(candidate);
    expect(result.baseRevision).toBe(base);
    expect(result.target).toEqual(TARGET);
    expect(result.metadata.version).toBe('1.2.3');
    expect(result.bundle).toEqual({
      path: BUNDLE_PATH,
      version: '1.2.3',
      sha256: sha256Hex(
        repo.git(['show', `${candidate}:${BUNDLE_PATH}`]).toString(),
      ),
    });
    expect(result.targetBindings.kind).toBe('insights-target-bindings');
    expect(result.targetBindings.channel).toBe(TARGET.channel);
    expect(result.targetBindings.metadataSha256).toBe(result.metadata.sha256);
    expect(result.targetBindings.targets).toEqual([]);
    expect(result.sourceClosure.paths).toEqual([
      SOURCE_PATH,
      SHARED_SOURCE_PATH,
    ]);

    const byPath = new Map(result.inputs.map((entry) => [entry.path, entry]));
    expect(byPath.get(METADATA_PATH)?.kind).toBe('compiled-metadata');
    expect(byPath.get(BUNDLE_PATH)?.kind).toBe('bundle');
    expect(byPath.get(BINDING_PATH)?.kind).toBe('artifact-evidence');
    expect(byPath.get(PROMPT_PATH)?.kind).toBe('prompt');
    expect(byPath.get(SCHEMA_PATH)?.kind).toBe('schema');
    expect(byPath.get(MODEL_PATH)?.kind).toBe('model-config');
    expect(byPath.get(POLICY_PATH)?.kind).toBe('policy');
    expect(byPath.get('insights/registry/providers.json')?.kind).toBe(
      'registry',
    );
    expect(byPath.get(SOURCE_PATH)?.kind).toBe('source');
    expect(byPath.get(SHARED_SOURCE_PATH)?.kind).toBe('source');
    expect(byPath.get(RESEARCH_PATH)?.kind).toBe('research-delta');
    expect(result.relevantChangedPaths).toEqual(
      [RESEARCH_PATH, SOURCE_PATH].sort(),
    );
    for (const input of result.inputs)
      expect(input.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(promotionRelevantInputFingerprint(result.inputs)).toMatch(
      /^[0-9a-f]{64}$/,
    );
    const sourceInputs = result.inputs.filter(
      (entry) => entry.kind === 'source',
    );
    const expectedSourceFingerprint = sha256Hex(
      canonicalJson({
        schemaVersion: PROMOTION_REPORT_SCHEMA_VERSION,
        kind: 'insights-promotion-relevant-inputs',
        inputs: sourceInputs,
      }),
    );
    expect(result.sourceClosure).toEqual({
      paths: [SOURCE_PATH, SHARED_SOURCE_PATH],
      fingerprint: expectedSourceFingerprint,
      provenance: 'trusted-read-only-resolver',
      completeness: 'unverified',
    });
  });

  test('rejects a changed source file outside the declared closure', () => {
    const repo = fixture('promotion-inputs-source-gap');
    seed(repo);
    devCandidate(repo);
    repo.write('patches/src/main/kotlin/other/Uncovered.kt', 'class Other\n');
    repo.commit('uncovered source');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('SOURCE_COVERAGE_INCOMPLETE');
  });

  test('rejects absent compiled metadata instead of treating it as empty', () => {
    const repo = fixture('promotion-inputs-missing-metadata');
    seed(repo);
    devCandidate(repo);
    const error = inputError(() =>
      derivePromotionCandidateInputs(
        options(repo, { metadataPath: 'missing-metadata.json' }),
      ),
    );
    expect(error.code).toBe('MISSING_REQUIRED_INPUT');
  });

  test('rejects a target binding that is stale for the fresh metadata', () => {
    const repo = fixture('promotion-inputs-stale-binding');
    seed(repo);
    devCandidate(repo);
    const binding = JSON.parse(
      readFileSync(join(repo.path, BINDING_PATH), 'utf8'),
    );
    binding.metadataSha256 = 'f'.repeat(64);
    repo.write(BINDING_PATH, canonicalJson(binding));
    repo.commit('stale target binding');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('TARGET_BINDING_MISMATCH');
  });

  test('rejects target bindings whose targets differ from the derived report', () => {
    const repo = fixture('promotion-inputs-different-targets');
    seed(repo);
    devCandidate(repo);
    const binding = JSON.parse(
      readFileSync(join(repo.path, BINDING_PATH), 'utf8'),
    );
    binding.targets = [{ packageName: 'com.example.other', version: '9.9' }];
    repo.write(BINDING_PATH, canonicalJson(binding));
    repo.commit('different target binding');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('TARGET_BINDING_MISMATCH');
  });

  test('requires both trusted revision pins', () => {
    const repo = fixture('promotion-inputs-missing-pin');
    seed(repo);
    devCandidate(repo);
    const error = inputError(() =>
      derivePromotionCandidateInputs(
        options(repo, {
          expectedCandidateRevision: undefined as unknown as string,
        }),
      ),
    );
    expect(error.code).toBe('REF_INVALID');
  });

  test('rejects a pin that does not match the resolved branch head', () => {
    const repo = fixture('promotion-inputs-moved-pin');
    seed(repo);
    devCandidate(repo);
    const error = inputError(() =>
      derivePromotionCandidateInputs(
        options(repo, { expectedCandidateRevision: 'f'.repeat(40) }),
      ),
    );
    expect(error.code).toBe('REF_MOVED');
  });

  test('rejects changed patch resources outside the closure', () => {
    const repo = fixture('promotion-inputs-resource-gap');
    seed(repo);
    devCandidate(repo);
    repo.write(
      'patches/src/main/resources/res/values/strings.xml',
      '<resources/>\n',
    );
    repo.commit('resource change');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('SOURCE_COVERAGE_INCOMPLETE');
  });

  test('rejects changed root settings outside the closure', () => {
    const repo = fixture('promotion-inputs-settings-gap');
    seed(repo);
    devCandidate(repo);
    repo.write('settings.gradle.kts', 'rootProject.name = "fixture"\n');
    repo.commit('settings change');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('SOURCE_COVERAGE_INCOMPLETE');
  });

  test('rejects changed promotion machinery outside the closure', () => {
    const repo = fixture('promotion-inputs-verifier-gap');
    seed(repo);
    devCandidate(repo);
    repo.write(
      'scripts/insights/validate.ts',
      'export const changed = true;\n',
    );
    repo.commit('verifier change');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('SOURCE_COVERAGE_INCOMPLETE');
  });

  test('rejects a candidate that does not descend from the base', () => {
    const repo = fixture('promotion-inputs-ancestry');
    seed(repo);
    repo.commit('base');
    repo.git(['checkout', '--quiet', '--orphan', 'dev']);
    repo.write('unrelated.txt', 'unrelated\n');
    repo.commit('unrelated candidate');

    const error = inputError(() =>
      derivePromotionCandidateInputs(options(repo)),
    );
    expect(error.code).toBe('NOT_ANCESTOR');
  });

  test('resolves only exact local branch refs and verifies ancestry', () => {
    const repo = fixture('promotion-inputs-git');
    seed(repo);
    const { base, candidate } = devCandidate(repo);
    const resolver = createGitPromotionProducerResolver(repo.path, REPOSITORY);
    expect(resolver.resolveBranch('dev')).toBe(candidate);
    expect(resolver.resolveBranch('refs/heads/main')).toBe(base);
    expect(resolver.readBlob(candidate, METADATA_PATH)).toEqual(
      Buffer.from(repo.git(['show', `${candidate}:${METADATA_PATH}`])),
    );
    expect(() => resolver.resolveBranch('HEAD')).toThrow(/does not resolve/);
    expect(() => resolver.resolveBranch('missing')).toThrow(/does not resolve/);
  });
});

describe('promotion validator adapter', () => {
  test('recomputes its identity and a passing result from actual bytes', () => {
    const repo = fixture('promotion-validator');
    seed(repo);
    devCandidate(repo);
    const result = derivePromotionCandidateInputs(options(repo));
    const adapter = createPromotionValidatorAdapter({
      repositoryRoot: repo.path,
      validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
      expectedValidatorVersion: PROMOTION_VALIDATOR_VERSION,
    });
    expect(adapter.version).toBe(PROMOTION_VALIDATOR_VERSION);
    expect(adapter.digest).toMatch(/^[0-9a-f]{64}$/);

    const validation = adapter.validate({
      target: result.target,
      candidateRevision: result.candidateRevision,
      baseRevision: result.baseRevision,
      relevantInputs: result.inputs,
      metadata: result.metadataFile,
      bundle: result.bundleFile,
      targetBinding: result.targetBindingFile,
    });
    expect(validation.status).toBe('passed');
    expect(validation.validatorVersion).toBe(adapter.version);
    expect(validation.validatorDigest).toBe(adapter.digest);
    expect(validation.resultDigest).toMatch(/^[0-9a-f]{64}$/);

    const tampered = Uint8Array.from(result.metadataFile.bytes);
    tampered[0] = tampered[0]! ^ 0xff;
    const failed = adapter.validate({
      target: result.target,
      candidateRevision: result.candidateRevision,
      baseRevision: result.baseRevision,
      relevantInputs: result.inputs,
      metadata: { ...result.metadataFile, bytes: tampered },
      bundle: result.bundleFile,
      targetBinding: result.targetBindingFile,
    });
    expect(failed.status).not.toBe('passed');
    expect(failed.resultDigest).not.toBe(validation.resultDigest);
  });

  test('rejects empty or incomplete relevant-input coverage', () => {
    const repo = fixture('promotion-validator-coverage');
    seed(repo);
    devCandidate(repo);
    const result = derivePromotionCandidateInputs(options(repo));
    const adapter = createPromotionValidatorAdapter({
      repositoryRoot: repo.path,
      validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
    });
    const common = {
      target: result.target,
      candidateRevision: result.candidateRevision,
      baseRevision: result.baseRevision,
      metadata: result.metadataFile,
      bundle: result.bundleFile,
      targetBinding: result.targetBindingFile,
    };
    const empty = adapter.validate({ ...common, relevantInputs: [] });
    expect(empty.status).not.toBe('passed');
    const incomplete = adapter.validate({
      ...common,
      relevantInputs: result.inputs.filter((entry) => entry.kind !== 'policy'),
    });
    expect(incomplete.status).not.toBe('passed');
  });

  test('rejects an unpinned validator identity claim', () => {
    const repo = fixture('promotion-validator-identity');
    seed(repo);
    devCandidate(repo);
    expect(() =>
      createPromotionValidatorAdapter({
        repositoryRoot: repo.path,
        validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
        expectedValidatorDigest: 'f'.repeat(64),
      }),
    ).toThrow(/validator implementation digest/);
  });
});

describe('promotion current state', () => {
  test('matches the report contract fingerprint formula exactly', () => {
    const repo = fixture('promotion-current-state');
    seed(repo);
    devCandidate(repo);
    const result = derivePromotionCandidateInputs(options(repo));
    const adapter = createPromotionValidatorAdapter({
      repositoryRoot: repo.path,
      validatorSourcePaths: [join(import.meta.dir, 'promotion-inputs.ts')],
    });
    const validation = adapter.validate({
      target: result.target,
      candidateRevision: result.candidateRevision,
      baseRevision: result.baseRevision,
      relevantInputs: result.inputs,
      metadata: result.metadataFile,
      bundle: result.bundleFile,
      targetBinding: result.targetBindingFile,
    });
    const byPath = new Map(result.inputs.map((entry) => [entry.path, entry]));
    const input = {
      target: result.target,
      candidateRevision: result.candidateRevision,
      baseRevision: result.baseRevision,
      intendedUse: 'controlled-test' as const,
      reviewProvider: {
        kind: 'fake' as const,
        production: false,
        identityDigest: sha256Hex('fixture-provider'),
      },
      inputs: result.inputs,
      metadata: {
        path: result.metadata.path,
        sha256: result.metadata.sha256,
      },
      bundle: {
        version: result.bundle.version,
        sha256: result.bundle.sha256,
      },
      targetFingerprint: result.targetBinding.sha256,
      sourceClosureFingerprint: result.sourceClosure.fingerprint,
      validation,
      evidenceDigest: sha256Hex('fixture-evidence'),
      engine: {
        version: 'review-engine-1',
        digest: sha256Hex('fixture-engine'),
      },
      promptPolicyDigest: byPath.get(PROMPT_PATH)!.sha256,
      schemaPolicyDigest: byPath.get(SCHEMA_PATH)!.sha256,
      modelConfigDigest: byPath.get(MODEL_PATH)!.sha256,
      enforcementPolicyDigest: byPath.get(POLICY_PATH)!.sha256,
    };
    const state = derivePromotionCurrentState(input);
    const {
      inputs,
      sourceClosureFingerprint: _sourceClosureFingerprint,
      ...reportInput
    } = input;
    const report = buildPromotionReport({
      ...reportInput,
      relevantInputs: inputs,
      sourceClosure: {
        revision: result.candidateRevision,
        fingerprint: input.sourceClosureFingerprint,
        completeness: 'unverified',
      },
      research: {
        status: 'completed',
        agent: 'fixture',
        result: 'Fixture research result.',
        verdictRefs: [],
      },
      createdAtIso: '2026-12-03T00:00:00Z',
      expiresAtIso: '2026-12-04T00:00:00Z',
    });
    expect(() =>
      assertPromotionReportMatchesDerivedInputs(report, result),
    ).not.toThrow();
    const moved = inputError(() =>
      assertPromotionReportMatchesDerivedInputs(
        { ...report, candidateRevision: 'f'.repeat(40) },
        result,
      ),
    );
    expect(moved.code).toBe('REPORT_MISMATCH');
    expect(state).toEqual({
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
    });

    const changed = derivePromotionCurrentState({
      ...input,
      evidenceDigest: sha256Hex('different-evidence'),
    });
    expect(changed.relevantInputFingerprint).toBe(
      state.relevantInputFingerprint,
    );
    expect(changed.reviewedRelevantInputFingerprint).not.toBe(
      state.reviewedRelevantInputFingerprint,
    );
  });
});
