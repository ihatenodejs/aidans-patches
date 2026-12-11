// Tests for scripts/insights/policy.ts and its enforcement wiring in
// inventory.ts. Synthetic fixtures only: every research record authored here
// is invented fixture data (com.example.synth), never real research. The real
// seed under insights/ is read-only input for the approved-baseline acceptance
// checks; nothing in the repository tree is written.
//
// Contract (agreed with the wiring and module owners):
// - loadEnforcementPolicy(datasetRoot) reads <datasetRoot>/policy/enforcement.json;
//   absent -> null; shape-invalid, non-canonical, wildcard/broad-scoped or
//   expired-exception files throw 'Invalid insights enforcement policy: ...'.
// - verifyPolicy rehashes metadata bytes against baselineMetadataSha256 and
//   every baselineDocuments entry against bytes on disk.
// - policyFingerprint is sha256 over RFC 8785 canonical JSON.
// - validateResearch: policy null/absent -> today's unconditional INS014 error.
//   'auto' + loader throw -> INS014 "could not be loaded". verifyPolicy failure
//   -> INS014 "failed verification". Both are blocking and fail closed.
//   verifyPolicy ok -> no gate INS014. verifyPolicy guarantees the current
//   metadata bytes equal the approved baseline digest, so every target
//   declared in the verified metadata existed at approval time: a declared
//   target with no observations document is an approved-baseline historical
//   gap and stays a warning, never an error. Documents whose path+bytes
//   match baselineDocuments stay historical (warnings exactly as today);
//   documents new or changed relative to baselineDocuments (byte digests)
//   are strict and escalate INS004/INS005/INS006/INS012 to errors for their
//   records. Exception entries the loader accepts but that are not exactly
//   enforceable, and expired entries reached through a directly passed
//   policy object, are blocking INS015 errors; strict classification still
//   applies on that fail-closed path and no INS014 is emitted on it. Strict
//   is always error regardless of policy.stages.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, fingerprint } from './canonical';
import { loadDataset } from './dataset';
import { packageSlug, versionSlug } from './ids';
import { validateResearch } from './inventory';
import type { ValidationReport } from './inventory';
import {
  loadEnforcementPolicy,
  policyFingerprint,
  verifyPolicy,
} from './policy';
import type { EnforcementPolicy } from './policy';
import type {
  Observation,
  ObservationsDocument,
  ReviewDecision,
} from './types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const realInsights = join(repoRoot, 'insights');
const realMetadataPath = join(repoRoot, 'patches-list.json');
const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));

// Approved seed baseline digests.
const approvedMetadataSha256 =
  '6af178e136ff9be82d9b00326f295987ecca04d366a09a65379b7fa1aa90ed18';
const approvedBaselineDocuments: Record<string, string> = {
  'apps/com.adobe.reader/26.9.2.50367/observations.json':
    'b164278511da02fb7f2230c335a07870a5ee587cf106af0415a88b8e724d71bb',
  'apps/com.adobe.reader/coverage-candidates.json':
    '3ea118d6357247e8af5ec38a86a2ac6ca269d8351cf8d2e1c516e1bbd1cac786',
  'apps/com.adobe.scan.android/26.09.25/observations.json':
    '954262962e83abc012d97946c7bda6421900e8b61031ba1f0fc3f2d25309bc8d',
  'apps/com.aftership.AfterShip/5.25.8/observations.json':
    '84a13d29ab5f315a44f702b96752e8d5e66da0381a8b851ceb810f6358ee1a3e',
  'apps/com.ashtoncofer.Buzz/1.53.0/observations.json':
    '779e048a3cb5e52e40358b47251849e0d2ed1798797635b1652eea722a8483d5',
  'apps/com.ashtoncofer.Buzz/1.54.0/observations.json':
    'b77df43bdb0f016c927b12a30c348e5e2f081de9ec47e8a4158d164c895c2a21',
  'apps/com.ashtoncofer.Buzz/1.72.0/observations.json':
    '755b1f35a7fa6727ff79e03358badd6322263fae79b468133eb318ed2b34abb3',
  'apps/com.ashtoncofer.Buzz/coverage-candidates.json':
    'ea576da48f682dda804c9e0d21442b1cadd97b005326c415a8dc60561706a416',
  'apps/com.avinside/10.2605.0/observations.json':
    '59ccead86022d983c9cb2957012d7504f989d816a8616222d45eb50a2fc391ba',
  'apps/com.avinside/10.2606.1/observations.json':
    'e62f6433a94cc1e3716618de217d572c27082ed43297735180a5f149f242c898',
  'apps/com.avinside/coverage-candidates.json':
    '059623ca426336468698a89635b9e6ffaaaf60c6aebda3161e232094ff1bf47a',
  'apps/com.bigduckgames.flow/6.0/observations.json':
    '45601d5ae97a9ce3496b2c8723a07fe9373ddfd320547f5fdae0ef241a8b8980',
  'apps/com.bigduckgames.flow/coverage-candidates.json':
    'a7ab0d4490e3332a2fb60d1a3c58c1226fceba02ae54c8507d45eeedfd45d159',
  'apps/com.creditkarma.mobile/26.40/observations.json':
    '2bf576d0099b7b4867a636ed6db89eb3e0039a93941d76f02caaf54f80a8e17a',
  'apps/com.creditkarma.mobile/26.47/observations.json':
    'f15ee87fd491fae2af281b41a2e2792bfdf8d8d01815e4be33963c0201f1f965',
  'apps/com.creditkarma.mobile/coverage-candidates.json':
    'fa656a40be0a42fc5da7d747adff54c6ab091a4e8744d29c6bbca3863be058d7',
  'apps/com.eab.se/26.19.22/observations.json':
    'daaaf8a097e5b77cc80c763ce0bfa21c9f1b6261aeda1496d9ab3abd42df1a03',
  'apps/com.eab.se/26.23.8/observations.json':
    '8546b431ce6061c1a2ecbc35654643766e82522a6014f51966b41b78551777c8',
  'apps/com.eab.se/coverage-candidates.json':
    '75859507508b3f39ba931b364e1e7efe187038de7d5e91654e7945425bf546b8',
  'apps/com.eumlab.android.prometronome/1.0.12/observations.json':
    '804700122455e15cc0aad33a8fff8f487c9b0b1f76896a8aba57ec8a0ad2c07a',
  'apps/com.eumlab.android.prometronome/1.14/observations.json':
    '9fbfbb8f02189319c7e16936af7a2fd8e3ea683f758f92fcf125fa9ca5306839',
  'apps/com.groundspeak.geocaching.intro/10.21.0/observations.json':
    '6e032a80e51e866de1f4d28789466db86893f473cc9f9de3b1a258b9fafbcb82',
  'apps/com.groundspeak.geocaching.intro/10.24.0/observations.json':
    'e5d666c3c2ff36e5a20330bd28e38829cdd8aca8a819be9c37f03f0d2c84d0cb',
  'apps/com.groundspeak.geocaching.intro/coverage-candidates.json':
    'e593b22c87cfdf13444fb7937cf36043a521315e070641614807ca488525e60a',
  'apps/com.instructure.candroid/8.10.0/observations.json':
    '86470b68b5a72ef4d373c78ad31e91a9e8c8221887f3babad756b51325cd12bf',
  'apps/com.instructure.candroid/8.12.0/observations.json':
    '23ae65d49c3df8c1db26203a77d825953911762c7c49e41ad5ac22f443712f6f',
  'apps/com.instructure.candroid/coverage-candidates.json':
    '4588d956f22a6d88265f5ecfe3cbe9f162cbd2bbc2c0e722ef6d7fb4cf7bbabb',
  'apps/com.nhl.gc1112.free/17.0.0/observations.json':
    'a579543fe43f8fb264eda8c99761f67d7f24be638d55773b3e696efa3af0faea',
  'apps/com.nhl.gc1112.free/17.2.0/observations.json':
    '229cc3819de64ae4275a7398adb05dd621984b6aa9c936bf10348bbce2f56fb7',
  'apps/com.nhl.gc1112.free/coverage-candidates.json':
    '13028c7c006673158587ad91151bfbf4e94793ee1e86091e05c2fa4dea117ecd',
  'apps/com.sezzle.sezzlemobile/5.3.24/observations.json':
    'bf9c6e125da33726e47042217ba8ebffec6db80a89245d640ded2a435566b4a2',
  'apps/com.sezzle.sezzlemobile/5.3.9/observations.json':
    'da496cc3a274f8efe209dd65811e6616b2f384b473cdd4a6699db03600d20c1a',
  'apps/com.sezzle.sezzlemobile/coverage-candidates.json':
    '9cc12b07e287430facf4cd522ac3f0b7996e040663691b3cd5d9d52120a7c6cb',
  'apps/com.sidelineswap.android/1.52.0/observations.json':
    '78eb07bbbe271db4a2ebfc2b056311be9bfcab08ff04a69cee6a3b93b6d47fd1',
  'apps/com.sidelineswap.android/2.3.2/observations.json':
    'c95728b060d49489fd635be27fe0b7226c53de5bf8b8cff0f103cbca96d0e647',
  'apps/com.sidelineswap.android/coverage-candidates.json':
    '6da5e11b8ac5f210c6e245442599ca97318fd2e3a8e485d111e3a38d4b905253',
  'apps/com.tripledot.blackjack/2.22.08/observations.json':
    'b2a915c85fa487611bbdeabcac4c907ffb4ad93c44fe0bff4e7111d2a6e837af',
  'apps/com.tripledot.blackjack/2.22.09/observations.json':
    'b38e527a653caaa7ac3b9c3da4311843b5cf013a497c2f4342d19d952dedddbb',
  'apps/com.tripledot.blackjack/2.23.01/observations.json':
    'ca74e71b06e64d4c6e5719e9077fc1411853fb602f8f49068255633af6cec699',
  'apps/com.tripledot.blackjack/coverage-candidates.json':
    '0e22c2cecc6d8f7af39a17694cf85120f1939f8f0a5e4d995f2d8dfc22d3d788',
  'apps/vo.threes.free/3.1.196608/observations.json':
    '707e0e0add89c550f05010b1fbe07ce1f600b757ab8d55f8c1f7ffdf9ee4de64',
  'apps/vo.threes.free/coverage-candidates.json':
    '3de5f8e5b1424b6389d70b0b9e7e515e6eb0273bb27ded64ed1d3320cac5f4e8',
  'registry/implementations.json':
    'f5e4f1afa4f6b3cd1e27e87af29e5bb15221df0474afb2552022664539b6274d',
  'registry/providers.json':
    '51671338140b54c8533be262f027662cdf2fe68397c994ac1d59c993cbc4e1f3',
  'registry/taxonomy.json':
    '49320952ff5575dee93ca4a6ee6a2d0d862639cbcfd69f095e6e87d3639dd9b2',
};

const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');
const utf8 = new TextEncoder();

const gateLoadFailure =
  /^Approved enforcement policy could not be loaded \(.+\); enforcement stays off and this report cannot establish a gate\.$/;
const gateVerificationFailure =
  /^Approved enforcement policy failed verification \(.+\); enforcement stays off and this report cannot establish a gate\.$/;
const unconditionalGate =
  'Authenticated baseline and enforcement policy, trusted current source and release bindings, fingerprint freshness inputs, and target-bound carry-forward review are not integrated; this report cannot establish a gate.';
const callerSuppliedBaseWarning =
  'Base metadata is caller-supplied and is not evidence of an approved baseline.';

type Diagnostic = ValidationReport['diagnostics'][number];
type PolicyInput = EnforcementPolicy | null | 'auto';

function where(
  report: ValidationReport,
  code: string,
  severity?: Diagnostic['severity'],
  version?: string | null,
): Diagnostic[] {
  return report.diagnostics.filter(
    (d) =>
      d.code === code &&
      (!severity || d.severity === severity) &&
      (version === undefined || d.version === version),
  );
}
function whereMessage(
  report: ValidationReport,
  code: string,
  fragment: RegExp,
): Diagnostic[] {
  return report.diagnostics.filter(
    (d) => d.code === code && fragment.test(d.message),
  );
}
const errorCount = (report: ValidationReport): number =>
  report.diagnostics.filter((d) => d.severity === 'error').length;
const warningCodes = (report: ValidationReport): string =>
  [
    ...new Set(
      report.diagnostics
        .filter((d) => d.severity === 'warning')
        .map((d) => d.code),
    ),
  ]
    .sort()
    .join(',');

// ---------------------------------------------------------------------------
// Synthetic fixture builders
// ---------------------------------------------------------------------------

const syntheticPackage = 'com.example.synth';
const version123 = '1.2.3';
const version200 = '2.0.0';
const commit123 = '1'.repeat(40);
const commit200 = '2'.repeat(40);
const unrelatedDigest = 'a'.repeat(64);

function newRoot(prefix = 'insights-policy-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function put(root: string, path: string, value: unknown): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, canonicalJson(value));
}

function putBytes(root: string, path: string, bytes: Uint8Array): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

const readBytes = (root: string, path: string): Uint8Array =>
  readFileSync(join(root, path));

const taxonomyDocument = () => {
  const entries = (values: string[]) =>
    values.sort().map((value) => ({ value, description: value }));
  return {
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
  };
};

function writeRegistry(root: string): string[] {
  put(root, 'registry/providers.json', {
    documentType: 'provider-registry',
    schemaVersion: 1,
    providers: [
      {
        id: 'synthetic-provider',
        name: 'Synthetic Provider',
        officialLinks: ['https://synthetic.example/'],
        aliases: [{ type: 'provider', value: 'synthetic' }],
        corporateRelationships: [],
      },
    ],
  });
  put(root, 'registry/implementations.json', {
    documentType: 'implementation-registry',
    schemaVersion: 1,
    implementations: [
      {
        id: 'synthetic-implementation',
        providerId: 'synthetic-provider',
        ownership: 'provider',
        category: 'diagnostics',
        description: 'Synthetic fixture',
        aliases: [{ type: 'implementation', value: 'synthetic-impl' }],
        signatureDigests: [],
      },
    ],
  });
  put(root, 'registry/taxonomy.json', taxonomyDocument());
  return [
    'registry/providers.json',
    'registry/implementations.json',
    'registry/taxonomy.json',
  ];
}

interface TargetSpec {
  version: string;
  versionCodes: Record<string, number> | null;
}

function writeMetadata(root: string, targets: TargetSpec[]): Uint8Array {
  const metadata = {
    version: '1.0.0',
    patches: [
      {
        name: 'Synthetic patch',
        description: null,
        default: true,
        category: 'Privacy',
        dependencies: [],
        options: [],
        compatiblePackages: [
          {
            packageName: syntheticPackage,
            targets: targets.map((target) => ({
              version: target.version,
              versionCodes: target.versionCodes,
            })),
          },
        ],
      },
    ],
  };
  put(root, 'metadata.json', metadata);
  return readBytes(root, 'metadata.json');
}

function synthObservation(
  packageName: string,
  versionName: string,
  sequence: number,
  commit: string,
): Observation {
  const id = `obs-${packageSlug(packageName)}-${versionSlug(versionName)}-${String(sequence).padStart(3, '0')}`;
  const content = {
    id,
    artifact: null,
    implementationId: 'synthetic-implementation',
    category: 'diagnostics',
    party: 'third-party',
    presence: 'documented',
    analysisScope: 'Synthetic fixture scope only; no artifact was examined.',
    confidenceRationale:
      'Synthetic fixture rationale used only by policy tests.',
    toolRevision: null,
    catalogRevision: null,
    observedAt: null,
    recordedAt: `2026-10-${String(sequence).padStart(2, '0')}T00:00:00Z`,
    author: 'Synthetic fixture author',
    evidence: [
      {
        type: 'docs-path',
        path: 'docs/synthetic/architecture.md',
        commit,
        lines: { start: 1, end: 2 },
        kind: 'documented-source',
        asOf: '2026-09-30',
        note: 'Synthetic fixture evidence; not real research.',
      },
    ],
    supersedes: [],
  };
  return { ...content, scopeFingerprint: fingerprint(content) };
}

function synthDecision(
  recordId: string,
  scopeFingerprint: string,
): ReviewDecision {
  const content = {
    recordId,
    scopeFingerprint,
    disposition: 'accepted',
    reviewer: 'Synthetic independent reviewer',
    decidedAt: '2026-11-01T00:00:00Z',
    previousDecision: null,
  };
  return { id: fingerprint(content), ...content };
}

interface DocumentSpec {
  version: string;
  versionCode: number | null;
  accepted: boolean;
  commit: string;
  /** Decision whose scopeFingerprint does not match its record. */
  staleScope?: boolean;
  /** Decision copied verbatim from another document's record. */
  foreignDecisionId?: string;
}

const docPath = (version: string): string =>
  `apps/${syntheticPackage}/${versionSlug(version)}/observations.json`;

function writeObservations(
  root: string,
  spec: DocumentSpec,
): ObservationsDocument {
  const record = synthObservation(
    syntheticPackage,
    spec.version,
    1,
    spec.commit,
  );
  const decisions: ReviewDecision[] = [];
  if (spec.staleScope) {
    decisions.push(synthDecision(record.id, unrelatedDigest));
  } else if (spec.foreignDecisionId) {
    decisions.push(synthDecision(spec.foreignDecisionId, unrelatedDigest));
  } else if (spec.accepted) {
    decisions.push(synthDecision(record.id, record.scopeFingerprint));
  }
  const document: ObservationsDocument = {
    documentType: 'observations',
    schemaVersion: 1,
    packageName: syntheticPackage,
    versionName: spec.version,
    versionCode: spec.versionCode,
    observations: [record],
    decisions,
  };
  put(root, docPath(spec.version), document);
  return document;
}

interface SeedOptions {
  targets: TargetSpec[];
  documents?: DocumentSpec[];
}

interface Seed {
  root: string;
  metadataBytes: Uint8Array;
  documentPaths: string[];
}

function seedRoot(options: SeedOptions): Seed {
  const root = newRoot();
  const registryPaths = writeRegistry(root);
  const metadataBytes = writeMetadata(root, options.targets);
  const documentPaths = (options.documents ?? []).map((spec) => {
    writeObservations(root, spec);
    return docPath(spec.version);
  });
  return {
    root,
    metadataBytes,
    documentPaths: [...registryPaths, ...documentPaths],
  };
}

function coveredPolicy(
  seed: Seed,
  coveredPaths: string[],
  overrides: Partial<EnforcementPolicy> = {},
): EnforcementPolicy {
  const baselineDocuments: Record<string, string> = {};
  for (const path of coveredPaths)
    baselineDocuments[path] = sha256(readBytes(seed.root, path));
  return {
    kind: 'insights-enforcement-policy',
    policyVersion: 1,
    approvedBy: 'Synthetic maintainer (fixture)',
    approvedAt: '2026-11-01',
    approvalNote:
      'Synthetic fixture policy for policy.test.ts only; not a real approval.',
    baselineMetadataSha256: sha256(seed.metadataBytes),
    baselineDocuments,
    stages: { historical: 'warning', current: 'error', new: 'error' },
    exceptions: [],
    ...overrides,
  };
}

function validate(
  seed: Seed,
  policy: PolicyInput,
  extra: { baseRoot?: string; baseMetadataBytes?: Uint8Array } = {},
): ValidationReport {
  return validateResearch({
    datasetRoot: seed.root,
    metadataBytes: seed.metadataBytes,
    freshness: 'committed-snapshot',
    policy,
    ...extra,
  });
}

/** Canonical bytes under <datasetRoot>/policy/enforcement.json. */
function writePolicyFile(root: string, policy: EnforcementPolicy): void {
  putBytes(root, 'policy/enforcement.json', utf8.encode(canonicalJson(policy)));
}

/** Shape-valid policy whose digests are opaque constants; the loader does not
 * verify bytes, so loader and fingerprint tests need no dataset on disk. */
function syntheticPolicy(
  overrides: Partial<EnforcementPolicy> = {},
): EnforcementPolicy {
  return {
    kind: 'insights-enforcement-policy',
    policyVersion: 1,
    approvedBy: 'Synthetic maintainer (fixture)',
    approvedAt: '2026-11-01',
    approvalNote:
      'Synthetic fixture policy for policy.test.ts only; not a real approval.',
    baselineMetadataSha256: '1'.repeat(64),
    baselineDocuments: { 'registry/providers.json': '2'.repeat(64) },
    stages: { historical: 'warning', current: 'error', new: 'error' },
    exceptions: [],
    ...overrides,
  };
}

/** Covered 1.2.3 target plus a pending, uncovered 2.0.0 target: the baseline
 * for classification, exception and copied-record tests. */
function enforcementSeed(): Seed {
  return seedRoot({
    targets: [
      { version: version123, versionCodes: { arm64: 123 } },
      { version: version200, versionCodes: { arm64: 456 } },
    ],
    documents: [
      {
        version: version123,
        versionCode: 123,
        accepted: true,
        commit: commit123,
      },
      {
        version: version200,
        versionCode: 456,
        accepted: false,
        commit: commit200,
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// loadEnforcementPolicy
// ---------------------------------------------------------------------------

describe('loadEnforcementPolicy', () => {
  test('returns null when policy/enforcement.json is absent', () => {
    const root = newRoot();
    writeRegistry(root);
    expect(loadEnforcementPolicy(root)).toBeNull();
  });

  test('reads the canonical file at <datasetRoot>/policy/enforcement.json', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    const loaded = loadEnforcementPolicy(seed.root);
    expect(loaded).toEqual(policy);
    expect(verifyPolicy(loaded!, seed.metadataBytes, seed.root)).toEqual({
      ok: true,
    });
  });

  test('rejects malformed JSON', () => {
    const root = newRoot();
    putBytes(root, 'policy/enforcement.json', utf8.encode('{invalid'));
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
  });

  test('rejects missing and unknown fields', () => {
    const root = newRoot();
    const complete = syntheticPolicy();

    const missing = { ...complete } as Record<string, unknown>;
    delete missing.approvalNote;
    writePolicyFile(root, missing as EnforcementPolicy);
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );

    writePolicyFile(root, { ...complete, extra: true });
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
  });

  test('rejects wrong kind and non-object shapes', () => {
    const root = newRoot();
    writePolicyFile(root, { ...syntheticPolicy(), kind: 'other-kind' });
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
    putBytes(root, 'policy/enforcement.json', utf8.encode('[]'));
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
  });

  test('rejects non-canonical bytes: indented, compact, unsorted keys', () => {
    const root = newRoot();
    const policy = syntheticPolicy();
    putBytes(
      root,
      'policy/enforcement.json',
      utf8.encode(JSON.stringify(policy, null, 4)),
    );
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
    putBytes(
      root,
      'policy/enforcement.json',
      utf8.encode(JSON.stringify(policy)),
    );
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
    // Two-space indentation with a trailing newline still fails: keys are not
    // canonically sorted.
    putBytes(
      root,
      'policy/enforcement.json',
      utf8.encode(`${JSON.stringify(policy, null, 2)}\n`),
    );
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );
  });

  test('rejects digests that are not lowercase 64-hex', () => {
    const root = newRoot();
    for (const digest of [
      'A'.repeat(64),
      'abc123',
      `${'a'.repeat(63)}g`,
      'not-a-digest',
    ]) {
      writePolicyFile(
        root,
        syntheticPolicy({ baselineMetadataSha256: digest }),
      );
      expect(() => loadEnforcementPolicy(root)).toThrow(
        /Invalid insights enforcement policy:/,
      );
    }
  });

  test('rejects expiry values that are not real ISO dates', () => {
    const root = newRoot();
    for (const expiry of [
      '2026-02-30',
      '2026-1-1',
      'not-a-date',
      '2026/01/01',
    ]) {
      writePolicyFile(
        root,
        syntheticPolicy({
          exceptions: [
            {
              scope: docPath(version123),
              expiry,
              approver: 'Synthetic approver (fixture)',
            },
          ],
        }),
      );
      expect(() => loadEnforcementPolicy(root)).toThrow(
        /Invalid insights enforcement policy:/,
      );
    }
  });

  test('rejects wildcard, absolute, traversal, backslash and empty exception scopes', () => {
    const root = newRoot();
    for (const scope of [
      '*',
      'apps/*',
      `${syntheticPackage}.*`,
      '/etc/enforcement.json',
      'apps/../registry.json',
      'apps\\evil',
      '',
    ]) {
      writePolicyFile(
        root,
        syntheticPolicy({
          exceptions: [
            {
              scope,
              expiry: '2099-12-31',
              approver: 'Synthetic approver (fixture)',
            },
          ],
        }),
      );
      expect(() => loadEnforcementPolicy(root)).toThrow(
        /Invalid insights enforcement policy:/,
      );
    }
  });

  test('throws on expired exceptions and accepts today and future expiry', () => {
    const root = newRoot();
    const exception = {
      scope: docPath(version123),
      approver: 'Synthetic approver (fixture)',
    };
    writePolicyFile(
      root,
      syntheticPolicy({ exceptions: [{ ...exception, expiry: '2020-01-01' }] }),
    );
    expect(() => loadEnforcementPolicy(root)).toThrow(
      /Invalid insights enforcement policy:/,
    );

    const today = new Date().toISOString().slice(0, 10);
    writePolicyFile(
      root,
      syntheticPolicy({ exceptions: [{ ...exception, expiry: today }] }),
    );
    expect(loadEnforcementPolicy(root)).not.toBeNull();

    writePolicyFile(
      root,
      syntheticPolicy({ exceptions: [{ ...exception, expiry: '2099-12-31' }] }),
    );
    expect(loadEnforcementPolicy(root)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// verifyPolicy
// ---------------------------------------------------------------------------

describe('verifyPolicy', () => {
  test('accepts the unchanged synthetic seed', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths);
    expect(verifyPolicy(policy, seed.metadataBytes, seed.root)).toEqual({
      ok: true,
    });
  });

  test('rejects metadata bytes that differ from baselineMetadataSha256', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    const tampered = utf8.encode(
      new TextDecoder()
        .decode(seed.metadataBytes)
        .replace('"1.0.0"', '"1.0.1"'),
    );
    expect(sha256(tampered)).not.toBe(policy.baselineMetadataSha256);
    const result = verifyPolicy(policy, tampered, seed.root);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
  });

  test('rejects modified baseline document bytes on disk', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
      ],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    const bytes = readBytes(seed.root, docPath(version123));
    const corrupted = bytes.slice();
    corrupted[0] ^= 0x01;
    putBytes(seed.root, docPath(version123), corrupted);
    const result = verifyPolicy(policy, seed.metadataBytes, seed.root);
    expect(result.ok).toBe(false);
  });

  test('rejects missing baseline document files', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
      ],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    rmSync(join(seed.root, docPath(version123)));
    expect(verifyPolicy(policy, seed.metadataBytes, seed.root).ok).toBe(false);
  });

  test('accepts an empty baselineDocuments map when metadata matches', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
    });
    const policy = coveredPolicy(seed, [], {
      baselineDocuments: {},
    });
    expect(Object.keys(policy.baselineDocuments)).toEqual([]);
    expect(verifyPolicy(policy, seed.metadataBytes, seed.root)).toEqual({
      ok: true,
    });
  });

  test('throws on structurally unusable policy input', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
    });
    const broken = coveredPolicy(seed, seed.documentPaths);
    delete (broken as Partial<EnforcementPolicy>).baselineMetadataSha256;
    expect(() => verifyPolicy(broken, seed.metadataBytes, seed.root)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// policyFingerprint
// ---------------------------------------------------------------------------

describe('policyFingerprint', () => {
  const base = syntheticPolicy();

  const reverseKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .reverse()
          .map(([key, entry]) => [key, reverseKeys(entry)]),
      );
    return value;
  };

  test('is stable across clones, key order and JSON re-parsing', () => {
    const first = policyFingerprint(base);
    expect(policyFingerprint(base)).toBe(first);
    expect(policyFingerprint(structuredClone(base))).toBe(first);
    expect(policyFingerprint(reverseKeys(base) as EnforcementPolicy)).toBe(
      first,
    );
    expect(policyFingerprint(JSON.parse(JSON.stringify(base)))).toBe(first);
  });

  test('matches the fingerprint of the policy loaded from canonical bytes', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    expect(policyFingerprint(loadEnforcementPolicy(seed.root)!)).toBe(
      policyFingerprint(policy),
    );
  });

  test('changes when any policy field changes', () => {
    const baseline = policyFingerprint(base);
    const mutations: Array<[string, EnforcementPolicy]> = [
      ['approvedBy', { ...base, approvedBy: 'Other synthetic maintainer' }],
      ['approvedAt', { ...base, approvedAt: '2026-11-02' }],
      ['approvalNote', { ...base, approvalNote: 'Changed note (fixture).' }],
      [
        'baselineMetadataSha256',
        { ...base, baselineMetadataSha256: '3'.repeat(64) },
      ],
      [
        'baselineDocuments digest',
        {
          ...base,
          baselineDocuments: { 'registry/providers.json': '4'.repeat(64) },
        },
      ],
      [
        'baselineDocuments key',
        {
          ...base,
          baselineDocuments: {
            'registry/providers.json': '2'.repeat(64),
            'registry/other.json': '5'.repeat(64),
          },
        },
      ],
      [
        'stages.historical',
        {
          ...base,
          stages: { historical: 'error', current: 'error', new: 'error' },
        },
      ],
      [
        'stages.current',
        {
          ...base,
          stages: { historical: 'warning', current: 'warning', new: 'error' },
        },
      ],
      [
        'stages.new',
        {
          ...base,
          stages: { historical: 'warning', current: 'error', new: 'warning' },
        },
      ],
      [
        'exceptions',
        {
          ...base,
          exceptions: [
            {
              scope: 'registry/providers.json',
              expiry: '2099-12-31',
              approver: 'Synthetic approver (fixture)',
            },
          ],
        },
      ],
      ['policyVersion', { ...base, policyVersion: 2 }],
    ];
    for (const [, mutated] of mutations) {
      const changed = policyFingerprint(mutated);
      expect(changed).not.toBe(baseline);
      expect(changed).toMatch(/^[0-9a-f]{64}$/);
      expect(policyFingerprint(mutated)).toBe(changed);
    }
  });

  test('is a stable lowercase hex digest for the real approved policy', () => {
    const realPolicy = loadEnforcementPolicy(realInsights);
    expect(realPolicy).not.toBeNull();
    const first = policyFingerprint(realPolicy!);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(policyFingerprint(loadEnforcementPolicy(realInsights)!)).toBe(first);
  });
});

// ---------------------------------------------------------------------------
// validateResearch: the gate itself
// ---------------------------------------------------------------------------

describe('validateResearch gate', () => {
  test("policy null keeps today's unconditional INS014 error, byte-identical", () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
      ],
    });
    const report = validate(seed, null);
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toBe(unconditionalGate);
    expect(errorCount(report)).toBe(1);
  });

  test("'auto' without a policy file keeps the unconditional INS014 error", () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
      ],
    });
    const report = validate(seed, 'auto');
    expect(where(report, 'INS014', 'error')).toHaveLength(1);
    expect(errorCount(report)).toBe(1);
  });

  test('valid policy over the unchanged synthetic seed: no INS014, warnings only', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    expect(errorCount(report)).toBe(0);
    expect(report.diagnostics.some((d) => d.code === 'INS014')).toBe(false);
    expect(report.diagnostics.length).toBeGreaterThan(0);
    // Historical gaps keep today's warning severities exactly.
    expect(where(report, 'INS004', 'warning', version200)).toHaveLength(1);
    expect(
      whereMessage(report, 'INS006', /obs-com-example-synth-2\.0\.0-001/),
    ).toHaveLength(1);
    expect(where(report, 'INS006', 'error')).toHaveLength(0);
    expect(where(report, 'INS003', 'warning')).toHaveLength(1);
    expect(where(report, 'INS013', 'warning')).toHaveLength(1);
  });

  test('caller-supplied base metadata still warns and is not the gate error', () => {
    const seed = seedRoot({
      targets: [{ version: version123, versionCodes: { arm64: 123 } }],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
      ],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy, {
      baseRoot: seed.root,
      baseMetadataBytes: seed.metadataBytes,
    });
    expect(errorCount(report)).toBe(0);
    const ins014 = report.diagnostics.filter((d) => d.code === 'INS014');
    expect(ins014).toHaveLength(1);
    expect(ins014[0].severity).toBe('warning');
    expect(ins014[0].message).toBe(callerSuppliedBaseWarning);
  });
});

// ---------------------------------------------------------------------------
// validateResearch against the real approved seed
// ---------------------------------------------------------------------------

describe('validateResearch on the approved real seed', () => {
  test('approved record binds exactly the committed seed files', () => {
    const policy = loadEnforcementPolicy(realInsights);
    expect(policy).not.toBeNull();
    expect(policy!.kind).toBe('insights-enforcement-policy');
    expect(policy!.policyVersion).toBe(1);
    expect(policy!.approvedBy).toBe('Aidan (maintainer)');
    expect(policy!.approvedAt).toBe('2026-12-10');
    expect(typeof policy!.approvalNote).toBe('string');
    expect(policy!.approvalNote.length).toBeGreaterThan(0);
    expect(policy!.baselineMetadataSha256).toBe(approvedMetadataSha256);
    expect(policy!.baselineDocuments).toEqual(approvedBaselineDocuments);
    expect(policy!.stages).toEqual({
      historical: 'warning',
      current: 'error',
      new: 'error',
    });
    expect(policy!.exceptions).toEqual([]);
    const seedDocuments = [...loadDataset(realInsights).documents.keys()]
      .sort()
      .join(',');
    expect(seedDocuments).toBe(
      Object.keys(approvedBaselineDocuments).sort().join(','),
    );
  });

  test('unchanged seed verifies and reports warnings only, with no INS014', () => {
    const metadataBytes = readFileSync(realMetadataPath);
    const policy = loadEnforcementPolicy(realInsights)!;
    expect(verifyPolicy(policy, metadataBytes, realInsights)).toEqual({
      ok: true,
    });
    const report = validateResearch({
      datasetRoot: realInsights,
      metadataBytes,
      freshness: 'committed-snapshot',
      policy: 'auto',
    });
    expect(errorCount(report)).toBe(0);
    expect(report.diagnostics.some((d) => d.code === 'INS014')).toBe(false);
    expect(report.diagnostics.length).toBeGreaterThan(0);
    expect(warningCodes(report)).toBe(
      'INS003,INS004,INS006,INS007,INS011,INS012,INS013',
    );
  });

  test('metadata bytes differing from the approved digest are a stale baseline', () => {
    const realBytes = readFileSync(realMetadataPath);
    const text = new TextDecoder().decode(realBytes);
    const tamperedText = text.replace('"1.11.0-dev.2"', '"1.11.0-dev.3"');
    expect(tamperedText).not.toBe(text);
    const report = validateResearch({
      datasetRoot: realInsights,
      metadataBytes: utf8.encode(tamperedText),
      freshness: 'committed-snapshot',
      policy: loadEnforcementPolicy(realInsights),
    });
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateVerificationFailure);
  });
});

// ---------------------------------------------------------------------------
// validateResearch: strict-stage classification
// ---------------------------------------------------------------------------

describe('validateResearch strict classification', () => {
  test('new observation document without accepted review escalates to errors', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    expect(errorCount(report)).toBeGreaterThan(0);
    const noAccepted = where(report, 'INS004', 'error', version200);
    expect(noAccepted).toHaveLength(1);
    expect(noAccepted[0].message).toContain(
      'No independently accepted observations support this target',
    );
    const pending = whereMessage(
      report,
      'INS006',
      /obs-com-example-synth-2\.0\.0-001/,
    );
    expect(pending).toHaveLength(1);
    expect(pending[0].severity).toBe('error');
    // The baseline-covered target keeps warning-only treatment.
    expect(
      report.diagnostics.filter(
        (d) => d.version === version123 && d.severity === 'error',
      ),
    ).toHaveLength(0);
    expect(where(report, 'INS012', 'warning', version123)).toHaveLength(1);
  });

  test('a declared target without any observations document is a historical gap warning', () => {
    const seed = seedRoot({
      targets: [
        { version: version123, versionCodes: { arm64: 123 } },
        { version: version200, versionCodes: { arm64: 456 } },
        { version: '3.0.0', versionCodes: { arm64: 789 } },
      ],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
        {
          version: version200,
          versionCode: 456,
          accepted: true,
          commit: commit200,
        },
      ],
    });
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    // verifyPolicy matched the baseline metadata digest, so the 3.0.0 target
    // was declared at approval time: its absent research is an approved
    // historical gap, not a strict document.
    const missing = where(report, 'INS004', 'warning', '3.0.0');
    expect(missing).toHaveLength(1);
    expect(missing[0].message).toContain(
      'No version-specific observations exist for this target',
    );
    expect(where(report, 'INS004', 'error', '3.0.0')).toHaveLength(0);
    expect(errorCount(report)).toBe(0);
  });

  test('documented versionCode outside the variant map escalates INS005', () => {
    const seed = seedRoot({
      targets: [
        { version: version123, versionCodes: { arm64: 123 } },
        { version: version200, versionCodes: { arm64: 456 } },
      ],
      documents: [
        {
          version: version123,
          versionCode: 123,
          accepted: true,
          commit: commit123,
        },
        {
          version: version200,
          versionCode: 999,
          accepted: true,
          commit: commit200,
        },
      ],
    });
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    const codes = where(report, 'INS005', 'error', version200);
    expect(codes).toHaveLength(1);
    expect(codes[0].message).toContain('is not declared');
  });

  test('an empty baselineDocuments map classifies every document as strict', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, [], { baselineDocuments: {} });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    expect(where(report, 'INS004', 'error', version200)).toHaveLength(1);
    expect(where(report, 'INS006', 'error')).toHaveLength(1);
  });

  test('strict stays error even when policy stages request warnings', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
      {
        stages: { historical: 'warning', current: 'warning', new: 'warning' },
      },
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    expect(where(report, 'INS004', 'error', version200)).toHaveLength(1);
    expect(where(report, 'INS006', 'error')).toHaveLength(1);
  });

  test('modified baseline-covered document fails verifyPolicy as a blocking error', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths);
    writePolicyFile(seed.root, policy);
    // Append a syntactically valid pending record; the bytes no longer match.
    const document = JSON.parse(
      new TextDecoder().decode(readBytes(seed.root, docPath(version123))),
    ) as ObservationsDocument;
    document.observations.push(
      synthObservation(syntheticPackage, version123, 2, commit123),
    );
    put(seed.root, docPath(version123), document);
    const report = validate(seed, policy);
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateVerificationFailure);
  });

  test('tampered baselineMetadataSha256 in the policy file fails verification', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      baselineMetadataSha256: 'e'.repeat(64),
    });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateVerificationFailure);
  });

  test('tampered baselineDocuments digest in the policy file fails verification', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths);
    policy.baselineDocuments['registry/providers.json'] = 'f'.repeat(64);
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateVerificationFailure);
  });

  test('malformed, unknown-field and non-canonical policy files never run green', () => {
    const valid = syntheticPolicy();
    const cases: string[] = [
      '{invalid',
      canonicalJson({ ...valid, unexpectedField: 1 }),
      JSON.stringify(valid, null, 4),
      JSON.stringify(valid),
    ];
    for (const bytes of cases) {
      const fresh = enforcementSeed();
      putBytes(fresh.root, 'policy/enforcement.json', utf8.encode(bytes));
      const report = validate(fresh, 'auto');
      const gate = where(report, 'INS014', 'error');
      expect(gate).toHaveLength(1);
      expect(gate[0].message).toMatch(gateLoadFailure);
      expect(errorCount(report)).toBeGreaterThan(0);
    }
  });

  test('policy digest values that are not lowercase 64-hex never run green', () => {
    for (const digest of ['A'.repeat(64), 'abc123', 'not-a-digest']) {
      const seed = enforcementSeed();
      const policy = coveredPolicy(seed, seed.documentPaths, {
        baselineMetadataSha256: digest,
      });
      writePolicyFile(seed.root, policy);
      const report = validate(seed, 'auto');
      const gate = where(report, 'INS014', 'error');
      expect(gate).toHaveLength(1);
      expect(gate[0].message).toMatch(gateLoadFailure);
    }
  });
});

// ---------------------------------------------------------------------------
// validateResearch: scoped exceptions fail closed
// ---------------------------------------------------------------------------

describe('validateResearch exception policy', () => {
  test('expired exception in the policy file fails closed at load (INS014)', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: docPath(version200),
          expiry: '2020-01-01',
          approver: 'Synthetic approver (fixture)',
        },
      ],
    });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateLoadFailure);
  });

  test('wildcard exception scope in the policy file fails closed at load (INS014)', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: '*',
          expiry: '2099-12-31',
          approver: 'Synthetic approver (fixture)',
        },
      ],
    });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    const gate = where(report, 'INS014', 'error');
    expect(gate).toHaveLength(1);
    expect(gate[0].message).toMatch(gateLoadFailure);
  });

  test('broad-but-shape-clean exception scope is a blocking INS015 error', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: 'apps',
          expiry: '2099-12-31',
          approver: 'Synthetic approver (fixture)',
        },
      ],
    });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, 'auto');
    expect(report.diagnostics.some((d) => d.code === 'INS014')).toBe(false);
    const unenforceable = where(report, 'INS015', 'error');
    expect(unenforceable).toHaveLength(1);
    expect(unenforceable[0].message).toContain('is not enforceable');
    // Classification still applies alongside the fail-closed exception error.
    expect(where(report, 'INS004', 'error', version200)).toHaveLength(1);
  });

  test('directly passed policy object with expired expiry fails closed (INS015)', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: docPath(version200),
          expiry: '2020-01-01',
          approver: 'Synthetic approver (fixture)',
        },
      ],
    });
    const report = validate(seed, policy);
    expect(report.diagnostics.some((d) => d.code === 'INS014')).toBe(false);
    const expired = where(report, 'INS015', 'error');
    expect(expired).toHaveLength(1);
    expect(expired[0].message).toMatch(/expired \d{4}-\d{2}-\d{2}/);
    expect(where(report, 'INS004', 'error', version200)).toHaveLength(1);
  });

  test('directly passed policy object with an empty approver fails closed (INS015)', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: docPath(version200),
          expiry: '2099-12-31',
          approver: '',
        },
      ],
    });
    const report = validate(seed, policy);
    expect(report.diagnostics.some((d) => d.code === 'INS014')).toBe(false);
    const unenforceable = where(report, 'INS015', 'error');
    expect(unenforceable).toHaveLength(1);
    expect(unenforceable[0].message).toContain('is not enforceable');
  });

  test('valid unexpired exception scoped to one document downgrades only that document', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      exceptions: [
        {
          scope: docPath(version200),
          expiry: '2099-12-31',
          approver: 'Synthetic approver (fixture)',
        },
      ],
    });
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    expect(errorCount(report)).toBe(0);
    expect(where(report, 'INS004', 'warning', version200)).toHaveLength(1);
    expect(where(report, 'INS006', 'warning')).toHaveLength(1);
    expect(where(report, 'INS006', 'error')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// validateResearch: copied records and changed review hashes
// ---------------------------------------------------------------------------

describe('validateResearch copied records and review hashes', () => {
  test('accepted record copying baseline evidence into a strict document is rejected', () => {
    const seed = enforcementSeed();
    // The strict 2.0.0 document cites the same commit as the covered 1.2.3
    // document, so no citation is exclusive to the new version.
    writeObservations(seed.root, {
      version: version200,
      versionCode: 456,
      accepted: true,
      commit: commit123,
    });
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    const shared = where(report, 'INS012', 'error', version200);
    expect(shared).toHaveLength(1);
    expect(shared[0].message).toContain(
      'no citation exclusive to this version',
    );
    // The historical document keeps the same diagnostic as a warning.
    expect(where(report, 'INS012', 'warning', version123)).toHaveLength(1);
    expect(
      report.diagnostics.filter(
        (d) => d.version === version123 && d.severity === 'error',
      ),
    ).toHaveLength(0);
  });

  test('a decision whose review hash no longer matches its record is rejected', () => {
    const seed = enforcementSeed();
    writeObservations(seed.root, {
      version: version200,
      versionCode: 456,
      accepted: true,
      commit: commit200,
      staleScope: true,
    });
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    const invalid = where(report, 'INS002', 'error');
    expect(invalid).toHaveLength(1);
    expect(invalid[0].message).toContain(
      'decision scope does not match record',
    );
  });

  test('a decision copied verbatim from another document is rejected', () => {
    const seed = enforcementSeed();
    writeObservations(seed.root, {
      version: version200,
      versionCode: 456,
      accepted: false,
      commit: commit200,
      foreignDecisionId: `obs-${packageSlug(syntheticPackage)}-${versionSlug(version123)}-001`,
    });
    const policy = coveredPolicy(
      seed,
      seed.documentPaths.filter((path) => path !== docPath(version200)),
    );
    writePolicyFile(seed.root, policy);
    const report = validate(seed, policy);
    const invalid = where(report, 'INS002', 'error');
    expect(invalid).toHaveLength(1);
    expect(invalid[0].message).toContain('unknown record');
  });
});

// ---------------------------------------------------------------------------
// CLI acceptance: insights:check and insights:status
// ---------------------------------------------------------------------------

describe('insights CLI with enforcement policy', () => {
  interface CliResult {
    status: number | null;
    stdout: string;
    stderr: string;
  }
  function runCli(args: string[], cwd: string): CliResult {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', HOME: tmpdir() },
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  }

  test('check exits 0 with warnings only on the unchanged approved seed', () => {
    const result = runCli(
      ['check', '--metadata', realMetadataPath, '--dataset', realInsights],
      repoRoot,
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      errors: number;
      warnings: number;
      report: ValidationReport;
    };
    expect(parsed.errors).toBe(0);
    expect(parsed.warnings).toBeGreaterThan(0);
    expect(parsed.report.diagnostics.some((d) => d.code === 'INS014')).toBe(
      false,
    );
  });

  test('status exits 0 with warnings only on the unchanged approved seed', () => {
    const result = runCli(
      ['status', '--metadata', realMetadataPath, '--dataset', realInsights],
      repoRoot,
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as { errors: number };
    expect(parsed.errors).toBe(0);
  });

  test('a tampered policy file fails the check command', () => {
    const seed = enforcementSeed();
    const policy = coveredPolicy(seed, seed.documentPaths, {
      baselineMetadataSha256: 'e'.repeat(64),
    });
    writePolicyFile(seed.root, policy);
    const result = runCli(
      [
        'check',
        '--metadata',
        join(seed.root, 'metadata.json'),
        '--dataset',
        seed.root,
      ],
      seed.root,
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('failed verification');
    expect(result.stderr).toBe('');
  });

  test('a missing policy file keeps the unconditional gate error', () => {
    const seed = enforcementSeed();
    const result = runCli(
      [
        'check',
        '--metadata',
        join(seed.root, 'metadata.json'),
        '--dataset',
        seed.root,
      ],
      seed.root,
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain(
      'Authenticated baseline and enforcement policy',
    );
    expect(result.stderr).toBe('');
  });
});
