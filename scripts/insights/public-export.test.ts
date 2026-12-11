// Synthetic fixtures only. Nothing here is production research, a real release,
// a real reviewer, or publication authorization.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, fingerprint } from './canonical';
import { loadDataset } from './dataset';
import {
  computeDatasetDigests,
  producePublicInsightsExport,
} from './public-export';
import {
  coverageFingerprint,
  observationFingerprint,
  sourceManifestFingerprint,
} from './fingerprints';
import { FixtureRepo } from './git-fixtures';
import type {
  Coverage,
  CoverageDocument,
  ManifestEntry,
  Observation,
  ObservationsDocument,
  ReleaseBinding,
  ReviewDecision,
} from './types';

const repos: FixtureRepo[] = [];
const workspaces: string[] = [];

afterEach(() => {
  for (const repo of repos.splice(0)) repo.close();
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

const hex = (character: string) => character.repeat(64);
const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

function writeJson(path: string, value: unknown): string {
  const text = canonicalJson(value);
  writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 });
  return sha256(text);
}

const ROOT_FIELDS = [
  'schemaVersion',
  'kind',
  'dataset.revision.commit',
  'dataset.revision.digest',
  'dataset.digests.observations',
  'dataset.digests.coverage',
  'dataset.digests.registry',
  'dataset.digests.manifest',
  'bundle.version',
  'bundle.digest',
  'bundle.channel',
  'bundle.published',
  'bundle.verified',
  'methodology.url',
  'methodology.version',
  'redaction.status',
  'redaction.manifestSha256',
  'redaction.policyVersion',
  'findings[].id',
  'findings[].packageName',
  'findings[].version',
  'findings[].versionCode',
  'findings[].variant',
  'findings[].implementation.id',
  'findings[].implementation.name',
  'findings[].implementation.provider',
  'findings[].implementation.category',
  'findings[].implementation.party',
  'findings[].presence',
  'findings[].evidence.scope',
  'findings[].evidence.citations[].id',
  'findings[].evidence.citations[].kind',
  'findings[].evidence.citations[].url',
  'findings[].evidence.citations[].label',
  'findings[].coverage.patch.patchId',
  'findings[].coverage.patch.name',
  'findings[].coverage.patch.optionPredicate.network',
  'findings[].coverage.status',
  'findings[].coverage.targetedCategories[]',
  'findings[].coverage.verification',
  'findings[].review.status',
  'findings[].review.authenticated',
  'findings[].review.independent',
  'findings[].review.reviewerId',
  'findings[].review.reviewedDatasetCommit',
  'findings[].review.decidedAt',
  'findings[].review.attestationSha256',
  'findings[].redaction.status',
  'findings[].redaction.manifestSha256',
];

const FINDING_FIELDS = [
  'id',
  'packageName',
  'version',
  'versionCode',
  'variant',
  'implementation.id',
  'implementation.name',
  'implementation.provider',
  'implementation.category',
  'implementation.party',
  'presence',
  'evidence.scope',
  'evidence.citations[].id',
  'evidence.citations[].kind',
  'evidence.citations[].url',
  'evidence.citations[].label',
  'coverage.patch.patchId',
  'coverage.patch.name',
  'coverage.patch.optionPredicate.network',
  'coverage.status',
  'coverage.targetedCategories[]',
  'coverage.verification',
  'review.status',
  'review.authenticated',
  'review.independent',
  'review.reviewerId',
  'review.reviewedDatasetCommit',
  'review.decidedAt',
  'review.attestationSha256',
  'redaction.status',
  'redaction.manifestSha256',
];

function taxonomyEntries(values: readonly string[]) {
  return [...values]
    .sort()
    .map((value) => ({ value, description: `Synthetic ${value}` }));
}

const providers = {
  documentType: 'provider-registry',
  schemaVersion: 1,
  providers: [
    {
      id: 'example-provider',
      name: 'Example Provider',
      officialLinks: ['https://example.com/'],
      aliases: [],
      corporateRelationships: [],
    },
  ],
};

const implementations = {
  documentType: 'implementation-registry',
  schemaVersion: 1,
  implementations: [
    {
      id: 'example-analytics',
      providerId: 'example-provider',
      ownership: 'provider',
      category: 'analytics',
      description: 'Synthetic analytics implementation',
      aliases: [],
      signatureDigests: [],
    },
  ],
};

const taxonomy = {
  documentType: 'taxonomy',
  schemaVersion: 1,
  categories: taxonomyEntries([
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
  presence: taxonomyEntries([
    'documented',
    'static-detected',
    'runtime-observed',
    'not-detected-in-scope',
    'unknown',
  ]),
  coverage: taxonomyEntries([
    'targeted',
    'partial',
    'not-addressed',
    'unknown',
  ]),
  verification: taxonomyEntries([
    'documented',
    'application-tested',
    'scoped-behavior-tested',
    'unknown',
  ]),
  evidenceKinds: taxonomyEntries([
    'documented-source',
    'git-history',
    'artifact-static',
    'artifact-dynamic',
    'device-observation',
    'patch-verification',
    'review-decision',
  ]),
};

function acceptedDecision(
  recordId: string,
  scopeFingerprint: string,
  decidedAt: string,
): ReviewDecision {
  const content = {
    recordId,
    scopeFingerprint,
    disposition: 'accepted' as const,
    reviewer: 'Fixture reviewer',
    decidedAt,
    previousDecision: null,
  };
  return { id: fingerprint(content), ...content };
}

interface Fixture {
  repo: FixtureRepo;
  work: string;
  configPath: string;
  outputPath: string;
  manifestPath: string;
  gate2Path: string;
  config: Record<string, any>;
  manifest: Record<string, any>;
  revision: string;
  initialRevision: string;
}

function createFixture(): Fixture {
  const repo = FixtureRepo.create('public-export');
  repos.push(repo);
  const work = mkdtempSync(join(tmpdir(), 'insights-public-export-'));
  workspaces.push(work);
  const initialRevision = repo.commit('initial empty commit');

  const packageName = 'com.example.reader';
  const versionName = '3.0.0';
  const evidenceCommit = 'a'.repeat(40);
  const metadata = {
    version: '1.4.2',
    patches: [
      {
        name: 'Example privacy patch',
        category: 'Privacy',
        options: [{ key: 'network', type: 'kotlin.Boolean', values: null }],
        compatiblePackages: [
          {
            packageName,
            targets: [{ version: versionName, versionCodes: null }],
          },
        ],
      },
    ],
  };
  const metadataText = canonicalJson(metadata);

  const observationContent: Observation = {
    id: 'obs-com-example-reader-3.0.0-001',
    artifact: null,
    implementationId: 'example-analytics',
    category: 'analytics',
    party: 'third-party',
    presence: 'documented',
    analysisScope: 'Synthetic fixture scope; not production research.',
    confidenceRationale:
      'Synthetic fixture rationale; not artifact verification.',
    toolRevision: null,
    catalogRevision: null,
    observedAt: null,
    recordedAt: '2026-11-01T00:00:00Z',
    author: 'Fixture author',
    evidence: [
      {
        type: 'docs-path',
        path: 'docs/example/architecture.md',
        commit: evidenceCommit,
        lines: null,
        kind: 'documented-source',
        asOf: '2026-10-01',
        note: 'Synthetic fixture documentation citation.',
      },
    ],
    supersedes: [],
    scopeFingerprint: hex('0'),
  };
  observationContent.scopeFingerprint =
    observationFingerprint(observationContent);
  const observationDocument: ObservationsDocument = {
    documentType: 'observations',
    schemaVersion: 1,
    packageName,
    versionName,
    versionCode: 300,
    observations: [observationContent],
    decisions: [],
  };

  repo.write('insights/registry/providers.json', canonicalJson(providers));
  repo.write(
    'insights/registry/implementations.json',
    canonicalJson(implementations),
  );
  repo.write('insights/registry/taxonomy.json', canonicalJson(taxonomy));
  repo.write(
    `insights/apps/${packageName}/${versionName}/observations.json`,
    canonicalJson(observationDocument),
  );
  repo.write('patches-list.json', metadataText);
  const baseRevision = repo.commit('synthetic dataset base');

  observationDocument.decisions = [
    acceptedDecision(
      observationContent.id,
      observationContent.scopeFingerprint,
      '2026-11-02T00:00:00Z',
    ),
  ];
  repo.write(
    `insights/apps/${packageName}/${versionName}/observations.json`,
    canonicalJson(observationDocument),
  );

  const manifestEntries: ManifestEntry[] = [
    {
      path: 'patches/src/main/kotlin/app/aidan/patches/example/Example.kt',
      sha256: hex('c'),
    },
  ];
  const closureFingerprint = sourceManifestFingerprint(manifestEntries);
  const releaseBinding: ReleaseBinding = {
    channel: 'stable',
    bundleVersion: '1.4.2',
    sourceRevision: baseRevision,
    sourceTree: repo.treeOid(baseRevision),
    generatedRevision: baseRevision,
    metadataSha256: sha256(metadataText),
    assetName: 'patches.mpp',
    assetSha256: hex('d'),
    releaseTag: 'v1.4.2',
    provenanceRef: {
      type: 'git-commit',
      commit: baseRevision,
      kind: 'git-history',
      asOf: '2026-11-01',
      note: 'Synthetic fixture provenance; not a verified release.',
    },
  };
  const coverage: Coverage = {
    id: 'cov-com-example-reader-001',
    packageName,
    patchId: 'Example privacy patch',
    metadataSha256: sha256(metadataText),
    bundleVersion: '1.4.2',
    channel: 'stable',
    sourceRevision: baseRevision,
    closureFingerprint,
    optionPredicate: [{ key: 'network', value: true }],
    appliesToVersions: [versionName],
    coverage: 'partial',
    targetedCategories: ['analytics'],
    verification: 'documented',
    scopeNote: 'Synthetic fixture scope.',
    mitigationClaimScope: 'Synthetic fixture limitation.',
    evidence: [
      {
        type: 'git-commit',
        commit: baseRevision,
        kind: 'documented-source',
        asOf: '2026-11-01',
        note: 'Synthetic fixture source evidence.',
      },
    ],
    historicalAliases: [],
    author: 'Fixture author',
    scopeFingerprint: hex('0'),
    predecessor: null,
    supersededBy: null,
    promotedFrom: null,
  };
  coverage.scopeFingerprint = coverageFingerprint(coverage);
  const sourceId = `source:${baseRevision}:${closureFingerprint}`;
  const coverageDocument: CoverageDocument = {
    documentType: 'app-coverage',
    schemaVersion: 1,
    packageName,
    sourceBindings: [
      {
        sourceRevision: baseRevision,
        closureManifest: manifestEntries,
        closureFingerprint,
        author: 'Fixture author',
      },
    ],
    sourceDecisions: [
      acceptedDecision(sourceId, closureFingerprint, '2026-11-02T01:00:00Z'),
    ],
    releaseBindings: [releaseBinding],
    coverage: [coverage],
    carryForwards: [],
    decisions: [
      acceptedDecision(
        coverage.id,
        coverage.scopeFingerprint,
        '2026-11-02T02:00:00Z',
      ),
    ],
  };
  repo.write(
    `insights/apps/${packageName}/coverage.json`,
    canonicalJson(coverageDocument),
  );
  const revision = repo.commit('synthetic dataset coverage');
  repo.git(['-c', 'tag.gpgsign=false', 'tag', 'v1.4.2', baseRevision]);

  const dataset = loadDataset(join(repo.path, 'insights'));
  const digests = computeDatasetDigests(dataset);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const expected = {
    taskKey: 'synthetic-task',
    packetSha256: hex('1'),
    proposalSha256: hex('2'),
    modelId: 'synthetic-model',
    configSha256: hex('3'),
    promptPolicySha256: hex('4'),
    schemaPolicySha256: hex('5'),
    toolPolicySha256: hex('6'),
    providerId: 'synthetic-provider',
  };
  const payload = {
    kind: 'insights-reviewer-attestation',
    version: 1,
    principal: 'reviewer-alpha',
    taskKey: expected.taskKey,
    recordId: coverage.id,
    scopeFingerprint: coverage.scopeFingerprint,
    packetSha256: expected.packetSha256,
    proposalSha256: expected.proposalSha256,
    evidenceIds: ['ev-source'],
    modelId: expected.modelId,
    configSha256: expected.configSha256,
    promptPolicySha256: expected.promptPolicySha256,
    schemaPolicySha256: expected.schemaPolicySha256,
    toolPolicySha256: expected.toolPolicySha256,
    providerId: expected.providerId,
    keyId: 'key-1',
    issuedAt: '2026-12-01T11:00:00Z',
    expiresAt: '2026-12-01T13:00:00Z',
    verdict: 'accept',
  };
  const signature = sign(
    null,
    Buffer.from(`insights-reviewer-attestation-v1\n${fingerprint(payload)}`),
    privateKey,
  ).toString('base64url');
  const envelope = { version: 1, payload, signature };

  const trustPolicy = {
    kind: 'insights-reviewer-trust-policy',
    version: 1,
    enrollments: [
      {
        kind: 'insights-reviewer-enrollment',
        version: 1,
        principal: 'reviewer-alpha',
        credentialId: 'credential-reviewer',
        keyId: 'key-1',
        role: 'reviewer',
        publicKeyPem: publicKey
          .export({ type: 'spki', format: 'pem' })
          .toString(),
        allowedModelIds: [expected.modelId],
        allowedConfigSha256: [expected.configSha256],
        scopes: [{ datasetRevision: revision, taskKeys: [expected.taskKey] }],
        notBefore: '2026-01-01T00:00:00Z',
        notAfter: '2027-01-01T00:00:00Z',
        approvedAt: '2025-12-01T00:00:00Z',
        approver: 'operator-1',
        rotation: null,
        revocation: null,
      },
    ],
  };
  const gate2Records = {
    kind: 'insights-reviewer-gate2-records',
    version: 1,
    trustPolicy,
    services: [
      {
        kind: 'insights-review-service',
        version: 1,
        serviceId: 'service-1',
        credentialId: 'credential-service',
        notBefore: '2026-01-01T00:00:00Z',
        notAfter: '2027-01-01T00:00:00Z',
        revokedAt: null,
      },
    ],
    authorizations: [
      {
        kind: 'insights-reviewer-authorization',
        version: 1,
        authorizationId: 'authorization-1',
        serviceId: 'service-1',
        reviewer: {
          principal: 'reviewer-alpha',
          credentialId: 'credential-reviewer',
          keyId: 'key-1',
        },
        datasetRevision: revision,
        taskKeys: [expected.taskKey],
        notBefore: '2026-01-01T00:00:00Z',
        notAfter: '2027-01-01T00:00:00Z',
        revokedAt: null,
      },
    ],
    runs: [
      {
        kind: 'insights-reviewer-run',
        version: 1,
        runId: 'run-1',
        invocationId: 'invocation-1',
        authorizationId: 'authorization-1',
        serviceId: 'service-1',
        serviceCredentialId: 'credential-service',
        startedAt: '2026-12-01T10:30:00Z',
        authenticatedAt: '2026-12-01T10:31:00Z',
        completedAt: '2026-12-01T10:50:00Z',
        status: 'completed',
        reviewer: {
          principal: 'reviewer-alpha',
          credentialId: 'credential-reviewer',
          keyId: 'key-1',
        },
        author: {
          principal: 'author-alpha',
          credentialId: 'credential-author',
        },
        datasetRevision: revision,
        taskKey: expected.taskKey,
        recordId: coverage.id,
        scopeFingerprint: coverage.scopeFingerprint,
        packetSha256: expected.packetSha256,
        proposalSha256: expected.proposalSha256,
        evidenceIds: ['ev-source'],
        modelId: expected.modelId,
        configSha256: expected.configSha256,
        promptPolicySha256: expected.promptPolicySha256,
        schemaPolicySha256: expected.schemaPolicySha256,
        toolPolicySha256: expected.toolPolicySha256,
        providerId: expected.providerId,
        verdict: 'accept',
      },
    ],
  };
  const gate2Path = join(work, 'gate2.json');
  const gate2Sha256 = writeJson(gate2Path, gate2Records);

  const manifest = {
    kind: 'insights-redaction-manifest',
    schemaVersion: 1,
    status: 'complete',
    policyVersion: 'redaction-v1',
    datasetRevision: revision,
    bundle: {
      version: '1.4.2',
      digest: hex('d'),
      channel: 'stable',
    },
    allowedFields: [...ROOT_FIELDS].sort(),
    findings: [
      {
        id: observationContent.id,
        status: 'complete',
        fields: [...FINDING_FIELDS].sort(),
      },
    ],
  };
  const manifestPath = join(work, 'redaction.json');
  const manifestSha256 = writeJson(manifestPath, manifest);

  const config: Record<string, any> = {
    kind: 'insights-public-export-config',
    schemaVersion: 1,
    repositoryRoot: repo.path,
    dataset: {
      root: join(repo.path, 'insights'),
      revision: { commit: revision, digest: digests.revision },
      digests: {
        observations: digests.observations,
        coverage: digests.coverage,
        registry: digests.registry,
        manifest: digests.manifest,
      },
    },
    release: {
      channel: 'stable',
      bundleVersion: '1.4.2',
      bundleDigest: hex('d'),
      metadataPath: join(repo.path, 'patches-list.json'),
      metadataSha256: sha256(metadataText),
      sourceRevision: baseRevision,
      sourceTree: repo.treeOid(baseRevision),
      generatedRevision: baseRevision,
      assetName: 'patches.mpp',
      assetSha256: hex('d'),
      releaseTag: 'v1.4.2',
      closureFingerprint,
      published: true,
      verified: true,
    },
    methodology: {
      url: 'https://github.com/example/repo/blob/main/insights/methodology.md',
      version: '2026-12-01',
    },
    redaction: {
      manifestPath,
      manifestSha256,
      policyVersion: 'redaction-v1',
    },
    gate2RecordsPath: gate2Path,
    gate2RecordsSha256: gate2Sha256,
    now: '2026-12-01T12:00:00Z',
    findings: [
      {
        observation: observationContent.id,
        coverage: coverage.id,
        patchName: 'Example privacy patch',
        implementation: {
          id: 'example-analytics',
          name: 'Example Analytics',
          provider: 'Example Provider',
          category: 'analytics',
          party: 'third-party',
        },
        evidence: {
          scope: 'documented',
          citations: [
            {
              id: 'ev-source',
              kind: 'documented-source',
              url: 'https://github.com/example/repo/blob/main/docs/example/architecture.md',
              label: 'Synthetic documentation citation',
            },
          ],
        },
        attestation: {
          reviewerId: 'reviewer-alpha',
          reviewedDatasetCommit: revision,
          envelope,
          expected,
        },
      },
    ],
  };
  const configPath = join(work, 'config.json');
  writeJson(configPath, config);

  return {
    repo,
    work,
    configPath,
    outputPath: join(work, 'public-export.json'),
    manifestPath,
    gate2Path,
    config,
    manifest,
    revision,
    initialRevision,
  };
}

function rewriteConfig(fixture: Fixture): void {
  writeJson(fixture.configPath, fixture.config);
}

function rewriteManifest(fixture: Fixture): void {
  const digest = writeJson(fixture.manifestPath, fixture.manifest);
  fixture.config.redaction.manifestSha256 = digest;
  rewriteConfig(fixture);
}

describe('public export producer', () => {
  test('emits canonical, validated, deterministic JSON atomically', () => {
    const fixture = createFixture();
    const first = producePublicInsightsExport({
      configPath: fixture.configPath,
      outputPath: fixture.outputPath,
    });
    expect(first.findings).toBe(1);
    const bytes = readFileSync(first.outputPath);
    expect(first.sha256).toBe(sha256(bytes));
    const text = bytes.toString('utf8');
    expect(text.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(text) as Record<string, any>;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.kind).toBe('insights-public-research');
    expect(parsed.dataset.revision.commit).toBe(fixture.revision);
    expect(parsed.bundle.channel).toBe('stable');
    expect(parsed.bundle.published).toBe(true);
    expect(parsed.bundle.verified).toBe(true);
    expect(parsed.redaction.status).toBe('complete');
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0].review).toMatchObject({
      status: 'authenticated-independent',
      authenticated: true,
      independent: true,
      reviewerId: 'reviewer-alpha',
      reviewedDatasetCommit: fixture.revision,
    });
    expect(parsed.findings[0].review.attestationSha256).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(parsed.findings[0].coverage).toMatchObject({
      patch: {
        patchId: null,
        name: 'Example privacy patch',
        optionPredicate: { network: true },
      },
      status: 'partial',
      targetedCategories: ['analytics'],
      verification: 'documented',
    });
    expect(parsed.findings[0].versionCode).toBe(300);
    expect(parsed.findings[0].variant).toBeNull();
    expect(statSync(first.outputPath).mode & 0o777).toBe(0o600);
    expect(
      readdirSync(fixture.work).some((name) => name.endsWith('.tmp')),
    ).toBe(false);

    const second = producePublicInsightsExport({
      configPath: fixture.configPath,
      outputPath: fixture.outputPath,
    });
    expect(readFileSync(second.outputPath)).toEqual(bytes);
    expect(second.sha256).toBe(first.sha256);
  });

  test('rejects a finding without an attestation', () => {
    const fixture = createFixture();
    delete fixture.config.findings[0].attestation;
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/attestation/);
  });

  test('rejects a stale or mismatched dataset revision', () => {
    const fixture = createFixture();
    fixture.config.dataset.revision.commit = fixture.initialRevision;
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/revision|working tree|match/i);
  });

  test('rejects an invalid reviewer signature', () => {
    const fixture = createFixture();
    fixture.config.findings[0].attestation.envelope.signature = 'A'.repeat(86);
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/did not verify/);
  });

  test('rejects an expired attestation', () => {
    const fixture = createFixture();
    fixture.config.now = '2026-12-01T14:00:00Z';
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/not currently valid|expired/i);
  });

  test('rejects a partially covering redaction manifest', () => {
    const fixture = createFixture();
    fixture.manifest.allowedFields = fixture.manifest.allowedFields.filter(
      (field: string) => field !== 'findings[].review.attestationSha256',
    );
    rewriteManifest(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/does not cover every emitted field/);
  });

  test('rejects a per-finding partial redaction manifest', () => {
    const fixture = createFixture();
    fixture.manifest.findings[0].fields =
      fixture.manifest.findings[0].fields.filter(
        (field: string) => field !== 'review.attestationSha256',
      );
    rewriteManifest(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/does not cover every emitted field/);
  });

  test('rejects a finding whose redaction did not complete', () => {
    const fixture = createFixture();
    fixture.manifest.findings[0].status = 'failed';
    rewriteManifest(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/not complete/);
  });

  test('rejects a mismatched bundle identity', () => {
    const fixture = createFixture();
    fixture.config.release.assetSha256 = hex('e');
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/bundle digest/i);
  });

  test('rejects release metadata absent from the generated revision', () => {
    const fixture = createFixture();
    fixture.config.release.generatedRevision = fixture.initialRevision;
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/generatedRevision/);
  });

  test('rejects an unsafe or symlinked output path', () => {
    const fixture = createFixture();
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: join(fixture.repo.path, 'site', 'insights-public.json'),
      }),
    ).toThrow(/site/);

    const target = join(fixture.work, 'target.json');
    writeFileSync(target, '{}\n');
    const link = join(fixture.work, 'link.json');
    symlinkSync(target, link);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: link,
      }),
    ).toThrow(/symlink/);
  });

  test('rejects a private path in an emitted field', () => {
    const fixture = createFixture();
    fixture.config.findings[0].evidence.citations[0].label =
      '/Users/aidan/private/evidence.smali';
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/private absolute path/);
  });

  test('rejects mismatched canonical dataset digests', () => {
    const fixture = createFixture();
    fixture.config.dataset.digests.observations = hex('f');
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/dataset digest observations/);
  });

  test('rejects a negative independence authorization', () => {
    const fixture = createFixture();
    const records = JSON.parse(
      readFileSync(fixture.gate2Path, 'utf8'),
    ) as Record<string, any>;
    records.runs[0].author.principal = 'reviewer-alpha';
    const digest = writeJson(fixture.gate2Path, records);
    fixture.config.gate2RecordsSha256 = digest;
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/Gate 2|author/i);
  });

  test('rejects a dirty dataset revision', () => {
    const fixture = createFixture();
    const target = join(
      fixture.repo.path,
      'insights/apps/com.example.reader/3.0.0/observations.json',
    );
    writeFileSync(target, `${readFileSync(target, 'utf8')}\n`);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow(/dirty|does not match/);
  });

  test('does not create the output when any gate fails', () => {
    const fixture = createFixture();
    fixture.config.release.assetSha256 = hex('e');
    rewriteConfig(fixture);
    expect(() =>
      producePublicInsightsExport({
        configPath: fixture.configPath,
        outputPath: fixture.outputPath,
      }),
    ).toThrow();
    expect(readdirSync(fixture.work)).not.toContain('public-export.json');
  });
});
