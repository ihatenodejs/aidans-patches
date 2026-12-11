// Deterministic, fail-closed public research export producer.
//
// This is an operator-invoked boundary, not an automatic publication path. It
// reads a protected configuration file and writes only an explicitly named
// output path; it never defaults into the site tree, authenticates no provider,
// and performs no network calls.
//
// The producer does not invent research acceptance. Every included finding must
// come from canonical dataset documents, have an accepted terminal decision in
// its own document, and carry a valid reviewer attestation verified by the
// existing v1 Ed25519 primitive. Gate 2 (authenticated execution, authorization
// and the author/reviewer relationship) is established by the dedicated Gate 2
// record verifier from a digest-pinned protected records file; it is never
// inferred from the signature here. Missing, stale, negative or unverifiable
// inputs fail closed.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  INSIGHTS_PUBLIC_KIND,
  INSIGHTS_PUBLIC_SCHEMA_VERSION,
  validatePublicResearchExport,
} from '../../site/src/data/insights';
import type {
  Category,
  EvidenceKind,
  EvidenceScope,
  Party,
  PublicResearchExport,
  PublicResearchFinding,
} from '../../site/src/data/insights';
import { canonicalJson } from './canonical';
import { checkCoverageInputs, loadDataset } from './dataset';
import type { Dataset } from './dataset';
import { parseMetadata } from './inventory';
import {
  authorizeReviewerDecision,
  validateGate2Records,
} from './reviewer-attestation-gate2';
import type { Gate2Records } from './reviewer-attestation-gate2';
import { validateReviewerAttestationPayload } from './reviewer-attestation-issuer';
import type { ReviewerAttestationPayload } from './reviewer-attestation-issuer';
import { verifyReviewerAttestation } from './reviewer-attestation';
import type { ReviewerSignatureCheck } from './reviewer-attestation';
import { toReviewerVerifierPolicy } from './reviewer-attestation-trust';
import type {
  Coverage,
  CoverageDocument,
  Observation,
  ObservationsDocument,
  OptionPredicate,
  ReviewDecision,
} from './types';

const FULL_REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STABLE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const PRIVATE_PATH =
  /(?:^|[\s"'(:=])\/(?:Users|home|root|private|var|tmp|etc|opt|Volumes|System|Library)\//u;
const ABSOLUTE_PATH = /(?:^|[\s"'(:=])\/(?!\/)/u;
const WINDOWS_PATH = /(?:^|[\s"'(=])[A-Za-z]:\\/u;
const SECRET =
  /(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})/u;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;

const CATEGORIES: readonly Category[] = [
  'analytics',
  'diagnostics',
  'advertising',
  'attribution',
  'identifiers',
  'marketing',
  'consent',
  'integrity',
  'other',
];
const PARTIES: readonly Party[] = ['first-party', 'third-party', 'unknown'];
const EVIDENCE_SCOPES: readonly EvidenceScope[] = [
  'documented',
  'static',
  'runtime',
  'unknown',
];
const EVIDENCE_KINDS: readonly EvidenceKind[] = [
  'documented-source',
  'git-history',
  'artifact-static',
  'artifact-dynamic',
  'device-observation',
  'patch-verification',
  'review-decision',
];

const CONFIG_KEYS = [
  'kind',
  'schemaVersion',
  'repositoryRoot',
  'dataset',
  'release',
  'methodology',
  'redaction',
  'gate2RecordsPath',
  'gate2RecordsSha256',
  'now',
  'findings',
] as const;
const DATASET_KEYS = ['root', 'revision', 'digests'] as const;
const REVISION_KEYS = ['commit', 'digest'] as const;
const DIGEST_KEYS = [
  'observations',
  'coverage',
  'registry',
  'manifest',
] as const;
const RELEASE_KEYS = [
  'channel',
  'bundleVersion',
  'bundleDigest',
  'metadataPath',
  'metadataSha256',
  'sourceRevision',
  'sourceTree',
  'generatedRevision',
  'assetName',
  'assetSha256',
  'releaseTag',
  'closureFingerprint',
  'published',
  'verified',
] as const;
const METHODOLOGY_KEYS = ['url', 'version'] as const;
const REDACTION_KEYS = [
  'manifestPath',
  'manifestSha256',
  'policyVersion',
] as const;
const FINDING_KEYS = [
  'observation',
  'coverage',
  'patchName',
  'implementation',
  'evidence',
  'attestation',
] as const;
const IMPLEMENTATION_KEYS = [
  'id',
  'name',
  'provider',
  'category',
  'party',
] as const;
const EVIDENCE_KEYS = ['scope', 'citations'] as const;
const CITATION_KEYS = ['id', 'kind', 'url', 'label'] as const;
const ATTESTATION_KEYS = [
  'reviewerId',
  'reviewedDatasetCommit',
  'envelope',
  'expected',
] as const;
const EXPECTED_KEYS = [
  'taskKey',
  'packetSha256',
  'proposalSha256',
  'modelId',
  'configSha256',
  'promptPolicySha256',
  'schemaPolicySha256',
  'toolPolicySha256',
  'providerId',
] as const;
const MANIFEST_KEYS = [
  'kind',
  'schemaVersion',
  'status',
  'policyVersion',
  'datasetRevision',
  'bundle',
  'allowedFields',
  'findings',
] as const;
const MANIFEST_BUNDLE_KEYS = ['version', 'digest', 'channel'] as const;
const MANIFEST_FINDING_KEYS = ['id', 'status', 'fields'] as const;

type Obj = Record<string, unknown>;

export class PublicExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicExportError';
  }
}

function fail(message: string): never {
  throw new PublicExportError(message);
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isObj(value: unknown): value is Obj {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function objectAt(value: unknown, path: string): Obj {
  if (!isObj(value)) fail(`${path} must be a plain object`);
  return value;
}

function exactKeys(value: Obj, keys: readonly string[], path: string): void {
  const allowed = new Set(keys);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.has(key))
      fail(`${path} has an unknown field ${String(key)}`);
  }
  for (const key of keys)
    if (!Object.prototype.hasOwnProperty.call(value, key))
      fail(`${path} is missing required field ${key}`);
}

function stringAt(
  value: Obj,
  key: string,
  path: string,
  options: {
    min?: number;
    max?: number;
    pattern?: RegExp;
    nullable?: boolean;
  } = {},
): string | null {
  const raw = value[key];
  if (raw === null && options.nullable) return null;
  if (typeof raw !== 'string')
    fail(
      `${path}.${key} must be a string${options.nullable ? ' or null' : ''}`,
    );
  const min = options.min ?? 1;
  const max = options.max ?? 500;
  if (raw.length < min || raw.length > max)
    fail(`${path}.${key} must contain between ${min} and ${max} characters`);
  if (CONTROL.test(raw))
    fail(`${path}.${key} must not contain control or bidirectional characters`);
  if (options.pattern !== undefined && !options.pattern.test(raw))
    fail(`${path}.${key} has an invalid format`);
  return raw;
}

function enumAt<T extends string>(
  value: Obj,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const raw = value[key];
  if (typeof raw !== 'string' || !allowed.includes(raw as T))
    fail(`${path}.${key} has an unsupported value`);
  return raw as T;
}

function boolAt(value: Obj, key: string, path: string): boolean {
  const raw = value[key];
  if (typeof raw !== 'boolean') fail(`${path}.${key} must be a boolean`);
  return raw;
}

function arrayAt(value: Obj, key: string, path: string): unknown[] {
  const raw = value[key];
  if (!Array.isArray(raw)) fail(`${path}.${key} must be an array`);
  return raw;
}

function timestampAt(value: Obj, key: string, path: string): string {
  const raw = stringAt(value, key, path, {
    min: 20,
    max: 30,
    pattern: TIMESTAMP,
  })!;
  const milliseconds = Date.parse(raw);
  if (!Number.isFinite(milliseconds))
    fail(`${path}.${key} must be a real timestamp`);
  const canonical = new Date(milliseconds).toISOString();
  if (raw !== canonical && raw !== canonical.replace('.000Z', 'Z'))
    fail(`${path}.${key} must be a canonical UTC timestamp`);
  return raw;
}

interface ConfigRevision {
  commit: string;
  digest: string;
}
interface ConfigDigests {
  observations: string;
  coverage: string;
  registry: string;
  manifest: string;
}
interface ConfigRelease {
  channel: 'stable';
  bundleVersion: string;
  bundleDigest: string;
  metadataPath: string;
  metadataSha256: string;
  sourceRevision: string;
  sourceTree: string;
  generatedRevision: string;
  assetName: string;
  assetSha256: string;
  releaseTag: string;
  closureFingerprint: string;
}
interface ConfigImplementation {
  id: string;
  name: string;
  provider: string | null;
  category: Category;
  party: Party;
}
interface ConfigCitation {
  id: string;
  kind: EvidenceKind;
  url: string;
  label: string;
}
interface ConfigAttestationExpected {
  taskKey: string;
  packetSha256: string;
  proposalSha256: string;
  modelId: string;
  configSha256: string;
  promptPolicySha256: string;
  schemaPolicySha256: string;
  toolPolicySha256: string;
  providerId: string;
}
interface ConfigAttestation {
  reviewerId: string;
  reviewedDatasetCommit: string;
  envelope: Obj;
  expected: ConfigAttestationExpected;
}
interface ConfigFinding {
  observation: string;
  coverage: string | null;
  patchName: string | null;
  implementation: ConfigImplementation | null;
  evidence: { scope: EvidenceScope; citations: ConfigCitation[] };
  attestation: ConfigAttestation;
}
interface Config {
  repositoryRoot: string;
  dataset: {
    root: string;
    revision: ConfigRevision;
    digests: ConfigDigests;
  };
  release: ConfigRelease;
  methodology: { url: string; version: string };
  redaction: {
    manifestPath: string;
    manifestSha256: string;
    policyVersion: string;
  };
  gate2RecordsPath: string;
  gate2RecordsSha256: string;
  now: string;
  findings: ConfigFinding[];
}

function parseConfig(input: unknown): Config {
  const root = objectAt(input, 'config');
  exactKeys(root, CONFIG_KEYS, 'config');
  if (root.kind !== 'insights-public-export-config')
    fail('config.kind must be insights-public-export-config');
  if (root.schemaVersion !== 1) fail('config.schemaVersion must equal 1');

  const datasetObject = objectAt(root.dataset, 'config.dataset');
  exactKeys(datasetObject, DATASET_KEYS, 'config.dataset');
  const revisionObject = objectAt(
    datasetObject.revision,
    'config.dataset.revision',
  );
  exactKeys(revisionObject, REVISION_KEYS, 'config.dataset.revision');
  const digestsObject = objectAt(
    datasetObject.digests,
    'config.dataset.digests',
  );
  exactKeys(digestsObject, DIGEST_KEYS, 'config.dataset.digests');

  const releaseObject = objectAt(root.release, 'config.release');
  exactKeys(releaseObject, RELEASE_KEYS, 'config.release');
  const channel = stringAt(releaseObject, 'channel', 'config.release', {
    max: 16,
  })!;
  if (channel !== 'stable')
    fail('config.release.channel must be stable for public export');
  const bundleVersion = stringAt(
    releaseObject,
    'bundleVersion',
    'config.release',
    { max: 200, pattern: STABLE_VERSION },
  )!;
  if (!STABLE_VERSION.test(bundleVersion))
    fail('config.release.bundleVersion must be an exact stable version');
  const bundleDigest = stringAt(
    releaseObject,
    'bundleDigest',
    'config.release',
    { min: 64, max: 64, pattern: SHA256 },
  )!;
  const assetSha256 = stringAt(releaseObject, 'assetSha256', 'config.release', {
    min: 64,
    max: 64,
    pattern: SHA256,
  })!;
  if (bundleDigest !== assetSha256)
    fail('config.release bundle digest must equal the published asset digest');
  const published = boolAt(releaseObject, 'published', 'config.release');
  const verified = boolAt(releaseObject, 'verified', 'config.release');
  if (!published || !verified)
    fail('config.release must assert a published and verified stable bundle');

  const methodologyObject = objectAt(root.methodology, 'config.methodology');
  exactKeys(methodologyObject, METHODOLOGY_KEYS, 'config.methodology');

  const redactionObject = objectAt(root.redaction, 'config.redaction');
  exactKeys(redactionObject, REDACTION_KEYS, 'config.redaction');

  const findingsRaw = arrayAt(root, 'findings', 'config');
  const findings = findingsRaw.map((raw, index) => {
    const path = `config.findings[${index}]`;
    const finding = objectAt(raw, path);
    exactKeys(finding, FINDING_KEYS, path);
    const observation = stringAt(finding, 'observation', path, {
      max: 493,
    })!;
    const coverage = stringAt(finding, 'coverage', path, {
      max: 493,
      nullable: true,
    });
    const patchName = stringAt(finding, 'patchName', path, {
      max: 200,
      nullable: true,
    });
    if ((coverage === null) !== (patchName === null))
      fail(`${path}: coverage and patchName must both be set or both be null`);
    let implementation: ConfigImplementation | null = null;
    if (finding.implementation !== null) {
      const implementationPath = `${path}.implementation`;
      const implementationObject = objectAt(
        finding.implementation,
        implementationPath,
      );
      exactKeys(implementationObject, IMPLEMENTATION_KEYS, implementationPath);
      implementation = {
        id: stringAt(implementationObject, 'id', implementationPath, {
          max: 128,
        })!,
        name: stringAt(implementationObject, 'name', implementationPath, {
          max: 200,
        })!,
        provider: stringAt(
          implementationObject,
          'provider',
          implementationPath,
          {
            max: 200,
            nullable: true,
          },
        ),
        category: enumAt(
          implementationObject,
          'category',
          implementationPath,
          CATEGORIES,
        ),
        party: enumAt(
          implementationObject,
          'party',
          implementationPath,
          PARTIES,
        ),
      };
    }

    const evidenceObject = objectAt(finding.evidence, `${path}.evidence`);
    exactKeys(evidenceObject, EVIDENCE_KEYS, `${path}.evidence`);
    const citationsRaw = arrayAt(
      evidenceObject,
      'citations',
      `${path}.evidence`,
    );
    const citations = citationsRaw.map((rawCitation, citationIndex) => {
      const citationPath = `${path}.evidence.citations[${citationIndex}]`;
      const citationObject = objectAt(rawCitation, citationPath);
      exactKeys(citationObject, CITATION_KEYS, citationPath);
      return {
        id: stringAt(citationObject, 'id', citationPath, { max: 128 })!,
        kind: enumAt(citationObject, 'kind', citationPath, EVIDENCE_KINDS),
        url: stringAt(citationObject, 'url', citationPath, {
          max: 2048,
        })!,
        label: stringAt(citationObject, 'label', citationPath, {
          max: 500,
        })!,
      };
    });
    if (citations.length === 0)
      fail(`${path}.evidence.citations must not be empty`);

    const attestationObject = objectAt(
      finding.attestation,
      `${path}.attestation`,
    );
    exactKeys(attestationObject, ATTESTATION_KEYS, `${path}.attestation`);
    const expectedObject = objectAt(
      attestationObject.expected,
      `${path}.attestation.expected`,
    );
    exactKeys(expectedObject, EXPECTED_KEYS, `${path}.attestation.expected`);
    const expected = {
      taskKey: stringAt(
        expectedObject,
        'taskKey',
        `${path}.attestation.expected`,
        { max: 256 },
      )!,
      packetSha256: stringAt(
        expectedObject,
        'packetSha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      proposalSha256: stringAt(
        expectedObject,
        'proposalSha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      modelId: stringAt(
        expectedObject,
        'modelId',
        `${path}.attestation.expected`,
        { max: 256 },
      )!,
      configSha256: stringAt(
        expectedObject,
        'configSha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      promptPolicySha256: stringAt(
        expectedObject,
        'promptPolicySha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      schemaPolicySha256: stringAt(
        expectedObject,
        'schemaPolicySha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      toolPolicySha256: stringAt(
        expectedObject,
        'toolPolicySha256',
        `${path}.attestation.expected`,
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      providerId: stringAt(
        expectedObject,
        'providerId',
        `${path}.attestation.expected`,
        { max: 256 },
      )!,
    };
    const envelope = objectAt(
      attestationObject.envelope,
      `${path}.attestation.envelope`,
    );
    return {
      observation,
      coverage,
      patchName,
      implementation,
      evidence: {
        scope: enumAt(
          evidenceObject,
          'scope',
          `${path}.evidence`,
          EVIDENCE_SCOPES,
        ),
        citations,
      },
      attestation: {
        reviewerId: stringAt(
          attestationObject,
          'reviewerId',
          `${path}.attestation`,
          { max: 200 },
        )!,
        reviewedDatasetCommit: stringAt(
          attestationObject,
          'reviewedDatasetCommit',
          `${path}.attestation`,
          { min: 40, max: 40, pattern: FULL_REVISION },
        )!,
        envelope,
        expected,
      },
    } satisfies ConfigFinding;
  });

  return {
    repositoryRoot: stringAt(root, 'repositoryRoot', 'config', {
      max: 4096,
    })!,
    dataset: {
      root: stringAt(datasetObject, 'root', 'config.dataset', {
        max: 4096,
      })!,
      revision: {
        commit: stringAt(revisionObject, 'commit', 'config.dataset.revision', {
          min: 40,
          max: 40,
          pattern: FULL_REVISION,
        })!,
        digest: stringAt(revisionObject, 'digest', 'config.dataset.revision', {
          min: 64,
          max: 64,
          pattern: SHA256,
        })!,
      },
      digests: {
        observations: stringAt(
          digestsObject,
          'observations',
          'config.dataset.digests',
          { min: 64, max: 64, pattern: SHA256 },
        )!,
        coverage: stringAt(
          digestsObject,
          'coverage',
          'config.dataset.digests',
          { min: 64, max: 64, pattern: SHA256 },
        )!,
        registry: stringAt(
          digestsObject,
          'registry',
          'config.dataset.digests',
          { min: 64, max: 64, pattern: SHA256 },
        )!,
        manifest: stringAt(
          digestsObject,
          'manifest',
          'config.dataset.digests',
          { min: 64, max: 64, pattern: SHA256 },
        )!,
      },
    },
    release: {
      channel: 'stable',
      bundleVersion,
      bundleDigest,
      metadataPath: stringAt(releaseObject, 'metadataPath', 'config.release', {
        max: 4096,
      })!,
      metadataSha256: stringAt(
        releaseObject,
        'metadataSha256',
        'config.release',
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      sourceRevision: stringAt(
        releaseObject,
        'sourceRevision',
        'config.release',
        { min: 40, max: 40, pattern: FULL_REVISION },
      )!,
      sourceTree: stringAt(releaseObject, 'sourceTree', 'config.release', {
        min: 40,
        max: 40,
        pattern: FULL_REVISION,
      })!,
      generatedRevision: stringAt(
        releaseObject,
        'generatedRevision',
        'config.release',
        { min: 40, max: 40, pattern: FULL_REVISION },
      )!,
      assetName: stringAt(releaseObject, 'assetName', 'config.release', {
        max: 200,
      })!,
      assetSha256,
      releaseTag: stringAt(releaseObject, 'releaseTag', 'config.release', {
        max: 200,
      })!,
      closureFingerprint: stringAt(
        releaseObject,
        'closureFingerprint',
        'config.release',
        { min: 64, max: 64, pattern: SHA256 },
      )!,
    },
    methodology: {
      url: stringAt(methodologyObject, 'url', 'config.methodology', {
        max: 2048,
      })!,
      version: stringAt(methodologyObject, 'version', 'config.methodology', {
        max: 200,
      })!,
    },
    redaction: {
      manifestPath: stringAt(
        redactionObject,
        'manifestPath',
        'config.redaction',
        { max: 4096 },
      )!,
      manifestSha256: stringAt(
        redactionObject,
        'manifestSha256',
        'config.redaction',
        { min: 64, max: 64, pattern: SHA256 },
      )!,
      policyVersion: stringAt(
        redactionObject,
        'policyVersion',
        'config.redaction',
        { max: 200 },
      )!,
    },
    gate2RecordsPath: stringAt(root, 'gate2RecordsPath', 'config', {
      max: 4096,
    })!,
    gate2RecordsSha256: stringAt(root, 'gate2RecordsSha256', 'config', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
    now: timestampAt(root, 'now', 'config'),
    findings,
  };
}

function realDirectory(path: string, label: string): string {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    fail(`${label} does not exist`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    fail(`${label} must be a real directory`);
  return realpathSync.native(path);
}

function readProtectedFile(
  path: string,
  label: string,
  baseDirectory: string,
): { path: string; bytes: Buffer; text: string } {
  const absolute = resolve(baseDirectory, path);
  const lexicalBase = resolve(baseDirectory);
  const realBase = realDirectory(lexicalBase, 'protected config directory');
  let target = absolute;
  if (absolute === lexicalBase || absolute.startsWith(`${lexicalBase}${sep}`)) {
    let current = realBase;
    const parts = relative(lexicalBase, absolute)
      .split(sep)
      .filter((part) => part.length > 0);
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]!);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (stat === undefined) fail(`${label} does not exist`);
      if (stat.isSymbolicLink()) fail(`${label} path contains a symlink`);
      const last = index === parts.length - 1;
      if (last) {
        if (!stat.isFile()) fail(`${label} must be a regular file`);
      } else if (!stat.isDirectory()) {
        fail(`${label} path component is not a directory`);
      }
    }
    target = current;
  } else {
    const directory = realDirectory(dirname(absolute), `${label} directory`);
    target = join(directory, basename(absolute));
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (stat === undefined) fail(`${label} does not exist`);
    if (stat.isSymbolicLink() || !stat.isFile())
      fail(`${label} must be a regular file`);
  }
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    fail(`${label} could not be opened safely`);
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail(`${label} must be valid UTF-8`);
  }
  return { path: target, bytes, text };
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fail(`${label} must contain valid JSON`);
  }
}

interface GitResult {
  status: number;
  stdout: string;
}

function git(root: string, args: string[]): GitResult {
  const result = spawnSync('git', args, {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
    },
  });
  if (result.error) fail(`Git read failed: ${result.error.message}`);
  return {
    status: result.status ?? -1,
    stdout: result.stdout?.toString('utf8') ?? '',
  };
}

interface RepositoryContext {
  repositoryRoot: string;
  datasetRoot: string;
}

function checkRepository(
  configuredRoot: string,
  datasetRoot: string,
  revision: string,
  release: ConfigRelease,
): RepositoryContext {
  const repositoryRoot = realDirectory(configuredRoot, 'repositoryRoot');
  const top = git(repositoryRoot, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) fail('repositoryRoot is not a usable Git repository');
  const topLevel = realpathSync.native(top.stdout.trim());
  if (topLevel !== repositoryRoot)
    fail('repositoryRoot must be the Git top-level directory');
  const shallow = git(repositoryRoot, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status !== 0)
    fail('could not determine whether repository history is shallow');
  if (shallow.stdout.trim() === 'true')
    fail('a shallow repository cannot establish a reachable dataset revision');

  const datasetReal = realDirectory(datasetRoot, 'dataset root');
  const datasetRelative = relative(repositoryRoot, datasetReal);
  if (
    datasetRelative.length === 0 ||
    datasetRelative.startsWith('..') ||
    isAbsolute(datasetRelative)
  )
    fail('dataset root must be inside repositoryRoot');

  const commitCheck = git(repositoryRoot, [
    'cat-file',
    '-e',
    `${revision}^{commit}`,
  ]);
  if (commitCheck.status !== 0)
    fail('dataset revision does not resolve to a commit in the repository');
  const reachable = git(repositoryRoot, [
    'merge-base',
    '--is-ancestor',
    revision,
    'HEAD',
  ]);
  if (reachable.status === 1)
    fail('dataset revision is not reachable from HEAD');
  if (reachable.status !== 0)
    fail('could not establish dataset revision reachability');

  const status = git(repositoryRoot, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignored=matching',
    '--',
    datasetRelative,
  ]);
  if (status.status !== 0) fail('could not inspect the dataset working tree');
  if (status.stdout.trim().length > 0)
    fail('dataset working tree is dirty; publish only a clean revision');
  const diff = git(repositoryRoot, [
    'diff',
    '--quiet',
    revision,
    '--',
    datasetRelative,
  ]);
  if (diff.status === 1)
    fail('dataset working tree does not match the selected revision');
  if (diff.status !== 0)
    fail(
      'could not compare the dataset working tree with the selected revision',
    );

  const sourceCheck = git(repositoryRoot, [
    'cat-file',
    '-e',
    `${release.sourceRevision}^{commit}`,
  ]);
  if (sourceCheck.status !== 0)
    fail('release sourceRevision does not resolve to a commit');
  const sourceTree = git(repositoryRoot, [
    'rev-parse',
    `${release.sourceRevision}^{tree}`,
  ]);
  if (
    sourceTree.status !== 0 ||
    sourceTree.stdout.trim() !== release.sourceTree
  )
    fail('release sourceTree does not match sourceRevision');
  const generatedCheck = git(repositoryRoot, [
    'cat-file',
    '-e',
    `${release.generatedRevision}^{commit}`,
  ]);
  if (generatedCheck.status !== 0)
    fail('release generatedRevision does not resolve to a commit');
  const tag = git(repositoryRoot, [
    'rev-parse',
    '--verify',
    `refs/tags/${release.releaseTag}^{commit}`,
  ]);
  if (tag.status !== 0)
    fail('releaseTag does not resolve to a tag in the repository');
  if (tag.stdout.trim() !== release.sourceRevision)
    fail('releaseTag does not resolve to the declared sourceRevision');

  return {
    repositoryRoot,
    datasetRoot: datasetReal,
  };
}

export interface DatasetDigests {
  revision: string;
  observations: string;
  coverage: string;
  registry: string;
  manifest: string;
}

/**
 * Deterministic digest assertions over the loaded canonical dataset. Group
 * digests are domain-separated; the revision digest covers the whole dataset.
 * They prove byte identity of local canonical documents, not Git provenance.
 */
export function computeDatasetDigests(dataset: Dataset): DatasetDigests {
  const entries = [...dataset.documents.entries()]
    .map(([path, document]) => ({
      path,
      type: document.documentType,
      digest: sha256(canonicalJson(document)),
    }))
    .sort((a, b) => compareUtf8(a.path, b.path));

  const digest = (
    domain: string,
    predicate: (entry: (typeof entries)[number]) => boolean,
  ): string => {
    const hash = createHash('sha256');
    hash.update(`${domain}\n`, 'utf8');
    for (const entry of entries)
      if (predicate(entry))
        hash.update(`${entry.path}\0${entry.digest}\n`, 'utf8');
    return hash.digest('hex');
  };

  return {
    revision: digest('insights-dataset-v1', () => true),
    observations: digest(
      'insights-dataset-observations-v1',
      (entry) => entry.type === 'observations',
    ),
    coverage: digest(
      'insights-dataset-coverage-v1',
      (entry) => entry.type === 'app-coverage',
    ),
    registry: digest(
      'insights-dataset-registry-v1',
      (entry) =>
        entry.type === 'provider-registry' ||
        entry.type === 'implementation-registry' ||
        entry.type === 'taxonomy',
    ),
    manifest: digest('insights-dataset-manifest-v1', () => true),
  };
}

function checkDatasetDigests(
  digests: DatasetDigests,
  expected: ConfigDigests,
): void {
  for (const key of DIGEST_KEYS)
    if (digests[key] !== expected[key])
      fail(
        `dataset digest ${key} does not match the canonical dataset at the selected revision`,
      );
}

interface ObservationEntry {
  document: ObservationsDocument;
  observation: Observation;
}
interface CoverageEntry {
  document: CoverageDocument;
  record: Coverage;
}
interface DatasetIndex {
  observations: Map<string, ObservationEntry>;
  coverage: Map<string, CoverageEntry>;
  implementations: Map<
    string,
    Dataset['implementations']['implementations'][number]
  >;
  providers: Map<string, Dataset['providers']['providers'][number]>;
}

function indexDataset(dataset: Dataset): DatasetIndex {
  const observations = new Map<string, ObservationEntry>();
  const coverage = new Map<string, CoverageEntry>();
  for (const document of dataset.documents.values()) {
    if (document.documentType === 'observations') {
      for (const observation of document.observations) {
        if (observations.has(observation.id))
          fail(`duplicate observation ID ${observation.id}`);
        observations.set(observation.id, { document, observation });
      }
    } else if (document.documentType === 'app-coverage') {
      for (const record of document.coverage) {
        if (coverage.has(record.id)) fail(`duplicate coverage ID ${record.id}`);
        coverage.set(record.id, { document, record });
      }
    }
  }
  return {
    observations,
    coverage,
    implementations: new Map(
      dataset.implementations.implementations.map((entry) => [entry.id, entry]),
    ),
    providers: new Map(
      dataset.providers.providers.map((entry) => [entry.id, entry]),
    ),
  };
}

function terminalDecision(
  decisions: readonly ReviewDecision[],
  recordId: string,
  label: string,
): ReviewDecision | undefined {
  const events = decisions.filter((decision) => decision.recordId === recordId);
  if (events.length === 0) return undefined;
  const previous = new Set(
    events
      .map((decision) => decision.previousDecision)
      .filter((value): value is string => value !== null),
  );
  const terminals = events.filter((decision) => !previous.has(decision.id));
  if (terminals.length !== 1) fail(`${label}: ambiguous review decision chain`);
  return terminals[0];
}

function requireAccepted(
  decisions: readonly ReviewDecision[],
  recordId: string,
  scopeFingerprint: string,
  label: string,
): void {
  const terminal = terminalDecision(decisions, recordId, label);
  if (terminal === undefined)
    fail(`${label}: no review decision; unpublished research is not accepted`);
  if (terminal.scopeFingerprint !== scopeFingerprint)
    fail(`${label}: review decision does not bind the record fingerprint`);
  if (terminal.disposition !== 'accepted')
    fail(`${label}: terminal review decision is not accepted`);
}

function acceptedRecordIds(decisions: readonly ReviewDecision[]): Set<string> {
  const result = new Set<string>();
  const recordIds = new Set(decisions.map((decision) => decision.recordId));
  for (const recordId of recordIds) {
    const terminal = terminalDecision(decisions, recordId, recordId);
    if (terminal?.disposition === 'accepted') result.add(recordId);
  }
  return result;
}

function requireNotSuperseded(
  entry: ObservationEntry,
  accepted: ReadonlySet<string>,
): void {
  for (const other of entry.document.observations) {
    if (
      other.id !== entry.observation.id &&
      other.supersedes.includes(entry.observation.id) &&
      accepted.has(other.id)
    )
      fail(
        `${entry.observation.id}: superseded by an accepted later observation`,
      );
  }
}

function predicateRecord(
  predicate: OptionPredicate,
): Record<string, boolean | string> | null {
  if (predicate === null) return null;
  const record: Record<string, boolean | string> = {};
  for (const selection of predicate) {
    if (Object.hasOwn(record, selection.key))
      fail('coverage option predicate contains a duplicate key');
    record[selection.key] = selection.value;
  }
  return Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => compareUtf8(a, b)),
  );
}

function implementationFor(
  config: ConfigImplementation | null,
  observation: Observation,
  dataset: DatasetIndex,
): ConfigImplementation | null {
  if (observation.implementationId === null) {
    if (config !== null)
      fail(
        `${observation.id}: config declares an implementation for an observation without one`,
      );
    return null;
  }
  if (config === null)
    fail(`${observation.id}: config omits its implementation`);
  const implementation = dataset.implementations.get(
    observation.implementationId,
  );
  if (implementation === undefined)
    fail(
      `${observation.id}: implementation ${observation.implementationId} is absent from the registry`,
    );
  if (config.id !== implementation.id)
    fail(`${observation.id}: implementation id does not match the observation`);
  if (config.category !== implementation.category)
    fail(
      `${observation.id}: implementation category does not match the registry`,
    );
  if (config.party !== observation.party)
    fail(
      `${observation.id}: implementation party must not exceed the observation`,
    );
  const ownershipParty: Party =
    implementation.providerId === null ? 'first-party' : 'third-party';
  if (observation.party !== 'unknown' && observation.party !== ownershipParty)
    fail(
      `${observation.id}: observation party contradicts implementation ownership`,
    );
  const provider =
    implementation.providerId === null
      ? null
      : (dataset.providers.get(implementation.providerId)?.name ?? null);
  if (implementation.providerId !== null && provider === null)
    fail(
      `${observation.id}: implementation provider is absent from the registry`,
    );
  if (config.provider !== provider)
    fail(
      `${observation.id}: implementation provider does not match the registry`,
    );
  return {
    id: config.id,
    name: config.name,
    provider,
    category: implementation.category,
    party: observation.party,
  };
}

interface ManifestFinding {
  id: string;
  status: 'complete';
  fields: string[];
}

interface Manifest {
  allowedFields: readonly string[];
  findings: readonly ManifestFinding[];
}

function stringListAt(
  value: Obj,
  key: string,
  path: string,
  min: number,
): string[] {
  const items = arrayAt(value, key, path);
  if (items.length < min)
    fail(`${path}.${key} must contain at least ${min} entries`);
  const result = items.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0 || CONTROL.test(item))
      fail(`${path}.${key}[${index}] must be a nonempty safe string`);
    return item;
  });
  const sorted = [...result].sort(compareUtf8);
  if (new Set(result).size !== result.length)
    fail(`${path}.${key} contains duplicate entries`);
  if (result.some((item, index) => item !== sorted[index]))
    fail(`${path}.${key} must be sorted by UTF-8 bytes`);
  return result;
}

function parseManifest(input: unknown, config: Config): Manifest {
  const root = objectAt(input, 'redaction manifest');
  exactKeys(root, MANIFEST_KEYS, 'redaction manifest');
  if (root.kind !== 'insights-redaction-manifest')
    fail('redaction manifest kind is unsupported');
  if (root.schemaVersion !== 1)
    fail('redaction manifest schemaVersion must equal 1');
  const status = stringAt(root, 'status', 'redaction manifest', { max: 32 })!;
  if (status !== 'complete') fail('redaction manifest status must be complete');
  const policyVersion = stringAt(root, 'policyVersion', 'redaction manifest', {
    max: 200,
  })!;
  if (policyVersion !== config.redaction.policyVersion)
    fail('redaction manifest policyVersion does not match config');
  const datasetRevision = stringAt(
    root,
    'datasetRevision',
    'redaction manifest',
    { min: 40, max: 40, pattern: FULL_REVISION },
  )!;
  if (datasetRevision !== config.dataset.revision.commit)
    fail('redaction manifest does not bind the selected dataset revision');
  const bundleObject = objectAt(root.bundle, 'redaction manifest.bundle');
  exactKeys(bundleObject, MANIFEST_BUNDLE_KEYS, 'redaction manifest.bundle');
  const bundle = {
    version: stringAt(bundleObject, 'version', 'redaction manifest.bundle', {
      max: 200,
    })!,
    digest: stringAt(bundleObject, 'digest', 'redaction manifest.bundle', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
    channel: stringAt(bundleObject, 'channel', 'redaction manifest.bundle', {
      max: 16,
    })!,
  };
  if (
    bundle.version !== config.release.bundleVersion ||
    bundle.digest !== config.release.bundleDigest ||
    bundle.channel !== config.release.channel
  )
    fail('redaction manifest bundle identity does not match config.release');
  const allowedFields = stringListAt(
    root,
    'allowedFields',
    'redaction manifest',
    1,
  );
  const findings = arrayAt(root, 'findings', 'redaction manifest').map(
    (raw, index) => {
      const path = `redaction manifest.findings[${index}]`;
      const entry = objectAt(raw, path);
      exactKeys(entry, MANIFEST_FINDING_KEYS, path);
      const findingStatus = stringAt(entry, 'status', path, { max: 32 })!;
      if (findingStatus !== 'complete')
        fail(`${path}: finding redaction is not complete`);
      return {
        id: stringAt(entry, 'id', path, { max: 493 })!,
        status: 'complete' as const,
        fields: stringListAt(entry, 'fields', path, 1),
      };
    },
  );
  const sortedFindingIds = findings.map((entry) => entry.id).sort(compareUtf8);
  if (
    new Set(findings.map((entry) => entry.id)).size !== findings.length ||
    findings.some((entry, index) => entry.id !== sortedFindingIds[index])
  )
    fail('redaction manifest findings must be unique and sorted by id');
  return {
    allowedFields,
    findings,
  };
}

/**
 * Deterministic leaf-path projection used by redaction manifests. Arrays are
 * collapsed to a single `[]` segment; object keys are UTF-8 sorted.
 */
export function leafFieldPaths(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) {
    const base = `${prefix}[]`;
    if (value.length === 0) return [base];
    const result: string[] = [];
    for (const item of value) result.push(...leafFieldPaths(item, base));
    return [...new Set(result)].sort(compareUtf8);
  }
  if (isObj(value)) {
    const keys = Object.keys(value).sort(compareUtf8);
    if (keys.length === 0) return [prefix.length === 0 ? '{}' : `${prefix}{}`];
    const result: string[] = [];
    for (const key of keys) {
      const child = prefix.length === 0 ? key : `${prefix}.${key}`;
      result.push(...leafFieldPaths(value[key], child));
    }
    return [...new Set(result)].sort(compareUtf8);
  }
  return [prefix.length === 0 ? '$' : prefix];
}

function assertCovered(
  leaves: readonly string[],
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const missing = leaves.filter((leaf) => !allowed.has(leaf));
  if (missing.length > 0)
    fail(
      `${label} does not cover every emitted field: ${missing
        .slice(0, 5)
        .join(', ')}`,
    );
}

function checkRedaction(
  manifest: Manifest,
  exportValue: PublicResearchExport,
): void {
  const allowed = new Set(manifest.allowedFields);
  assertCovered(leafFieldPaths(exportValue), allowed, 'redaction manifest');
  const entries = new Map(
    manifest.findings.map((finding) => [finding.id, finding]),
  );
  const includedIds = exportValue.findings
    .map((finding) => finding.id)
    .sort(compareUtf8);
  if (entries.size !== includedIds.length)
    fail('redaction manifest finding set does not match the export findings');
  for (const id of includedIds) {
    const entry = entries.get(id);
    if (entry === undefined)
      fail(`redaction manifest does not cover finding ${id}`);
    if (entry.status !== 'complete')
      fail(`redaction manifest marks finding ${id} as not complete`);
    assertCovered(
      leafFieldPaths(exportValue.findings.find((finding) => finding.id === id)),
      new Set(entry.fields),
      `redaction manifest finding ${id}`,
    );
  }
}

function assertSafePublicText(value: unknown, path: string): void {
  if (typeof value === 'string') {
    if (CONTROL.test(value))
      fail(`${path} contains control or bidirectional characters`);
    if (PRIVATE_PATH.test(value))
      fail(`${path} contains a private absolute path`);
    // URL fields are constrained to HTTPS or root-relative public paths by the
    // public contract. Every other string must not carry an absolute path.
    if (!path.endsWith('.url') && ABSOLUTE_PATH.test(value))
      fail(`${path} contains a private absolute path`);
    if (WINDOWS_PATH.test(value))
      fail(`${path} contains a private absolute path`);
    if (value.startsWith('\\\\') || value.startsWith('file://'))
      fail(`${path} contains an unsafe local reference`);
    if (PRIVATE_KEY.test(value)) fail(`${path} contains private key material`);
    if (SECRET.test(value)) fail(`${path} contains a credential-like secret`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertSafePublicText(item, `${path}[${index}]`),
    );
    return;
  }
  if (isObj(value))
    for (const key of Object.keys(value).sort(compareUtf8))
      assertSafePublicText(value[key], `${path}.${key}`);
}

function realPotentialPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    suffix.unshift(basename(current));
    current = parent;
  }
  const real = realpathSync.native(current);
  return join(real, ...suffix);
}

function assertSafeOutputPath(
  outputPath: string,
  context: {
    configPath: string;
    protectedPaths: readonly string[];
    repositoryRoot: string;
    datasetRoot: string;
  },
): string {
  if (typeof outputPath !== 'string' || outputPath.length === 0)
    fail('an explicit output path is required');
  if (outputPath.includes('\0')) fail('output path must not contain NUL');
  const absolute = resolve(outputPath);
  const candidate = realPotentialPath(absolute);
  const inside = (child: string, ancestor: string): boolean =>
    child === ancestor || child.startsWith(`${ancestor}${sep}`);
  if (inside(candidate, join(context.repositoryRoot, 'site')))
    fail('output must not target the site tree');
  if (inside(candidate, context.datasetRoot))
    fail('output must not target the dataset tree');
  if (inside(candidate, join(context.repositoryRoot, '.git')))
    fail('output must not target Git metadata');
  const segments = candidate.split(sep);
  if (
    basename(candidate) === 'insights-public.json' &&
    segments.includes('site')
  )
    fail('output must not target the site publication file');
  const protectedPaths = new Set([
    context.configPath,
    ...context.protectedPaths,
  ]);
  if (protectedPaths.has(candidate))
    fail('output must not overwrite a protected input');

  const parent = dirname(absolute);
  const realParent = realDirectory(parent, 'output directory');
  const target = join(realParent, basename(absolute));
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) fail('output path must not be a symlink');
    if (!existing.isFile()) fail('output path must be a regular file');
  }
  return target;
}

function writeAtomic(outputPath: string, json: string): void {
  const directory = dirname(outputPath);
  const temp = join(
    directory,
    `.${basename(outputPath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const bytes = Buffer.from(json, 'utf8');
    let offset = 0;
    while (offset < bytes.length)
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    const current = lstatSync(outputPath, { throwIfNoEntry: false });
    if (
      current !== undefined &&
      (current.isSymbolicLink() || !current.isFile())
    )
      fail('output path changed to an unsafe file during the write');
    chmodSync(temp, 0o600);
    renameSync(temp, outputPath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export interface PublicExportOptions {
  configPath: string;
  outputPath: string;
}

export interface PublicExportResult {
  outputPath: string;
  sha256: string;
  findings: number;
}

/**
 * Produce a sanitized public research export. Every protected input is explicit;
 * no output is written until all checks pass. Returns only after an atomic
 * rename of canonical JSON with restrictive permissions.
 */
export function producePublicInsightsExport(
  options: PublicExportOptions,
): PublicExportResult {
  const configAbsolute = resolve(options.configPath);
  const configFile = readProtectedFile(
    configAbsolute,
    'protected config',
    dirname(configAbsolute),
  );
  const config = parseConfig(parseJson(configFile.text, 'protected config'));
  const configDirectory = dirname(configFile.path);

  const gate2File = readProtectedFile(
    config.gate2RecordsPath,
    'Gate 2 review records',
    configDirectory,
  );
  if (sha256(gate2File.bytes) !== config.gate2RecordsSha256)
    fail('Gate 2 review records do not match their pinned digest');
  const gate2Input = parseJson(gate2File.text, 'Gate 2 review records');
  if (gate2File.text !== canonicalJson(gate2Input))
    fail('Gate 2 review records must be stored as canonical JSON');
  let gate2Records: Gate2Records;
  try {
    gate2Records = validateGate2Records(gate2Input);
  } catch (error) {
    return fail(
      `Gate 2 review records are invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const policy = toReviewerVerifierPolicy(gate2Records.trustPolicy);

  const manifestFile = readProtectedFile(
    config.redaction.manifestPath,
    'redaction manifest',
    configDirectory,
  );
  if (sha256(manifestFile.bytes) !== config.redaction.manifestSha256)
    fail('redaction manifest does not match its pinned digest');
  const manifestInput = parseJson(manifestFile.text, 'redaction manifest');
  if (manifestFile.text !== canonicalJson(manifestInput))
    fail('redaction manifest must be stored as canonical JSON');
  const manifest = parseManifest(manifestInput, config);

  const datasetRoot = resolve(configDirectory, config.dataset.root);
  const repository = checkRepository(
    resolve(configDirectory, config.repositoryRoot),
    datasetRoot,
    config.dataset.revision.commit,
    config.release,
  );

  const metadataFile = readProtectedFile(
    config.release.metadataPath,
    'release metadata',
    configDirectory,
  );
  if (sha256(metadataFile.bytes) !== config.release.metadataSha256)
    fail('release metadata does not match its pinned digest');
  let metadataVersion: string;
  try {
    metadataVersion = parseMetadata(metadataFile.bytes).version;
  } catch (error) {
    return fail(
      `release metadata is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (metadataVersion !== config.release.bundleVersion)
    fail('release metadata version does not match bundleVersion');
  const metadataRelative = relative(
    repository.repositoryRoot,
    metadataFile.path,
  );
  if (
    metadataRelative.length === 0 ||
    metadataRelative.startsWith('..') ||
    isAbsolute(metadataRelative)
  )
    fail('release metadata must be inside repositoryRoot');
  const generatedMetadata = git(repository.repositoryRoot, [
    'show',
    `${config.release.generatedRevision}:${metadataRelative.split(sep).join('/')}`,
  ]);
  if (generatedMetadata.status !== 0)
    fail('release metadata is not present at generatedRevision');
  if (
    sha256(Buffer.from(generatedMetadata.stdout, 'utf8')) !==
    config.release.metadataSha256
  )
    fail('release metadata bytes do not match generatedRevision');

  const dataset = loadDataset(datasetRoot);
  const digests = computeDatasetDigests(dataset);
  checkDatasetDigests(digests, config.dataset.digests);
  if (digests.revision !== config.dataset.revision.digest)
    fail('dataset revision digest does not match the canonical dataset');

  const index = indexDataset(dataset);
  const selectedIds = new Set<string>();
  const findings: PublicResearchFinding[] = [];
  for (const configFinding of config.findings) {
    const observationEntry = index.observations.get(configFinding.observation);
    if (observationEntry === undefined)
      fail(
        `finding ${configFinding.observation} is absent from the canonical dataset`,
      );
    const { document, observation } = observationEntry;
    if (selectedIds.has(observation.id))
      fail(`finding ${observation.id} is selected more than once`);
    selectedIds.add(observation.id);

    const accepted = acceptedRecordIds(document.decisions);
    requireAccepted(
      document.decisions,
      observation.id,
      observation.scopeFingerprint,
      observation.id,
    );
    requireNotSuperseded(observationEntry, accepted);

    const implementation = implementationFor(
      configFinding.implementation,
      observation,
      index,
    );

    let coverageView: PublicResearchFinding['coverage'];
    if (configFinding.coverage === null) {
      if (configFinding.patchName !== null)
        fail(`${observation.id}: patchName requires a coverage record`);
      coverageView = {
        patch: null,
        status: 'unknown',
        targetedCategories: [],
        verification: 'unknown',
      };
    } else {
      const coverageEntry = index.coverage.get(configFinding.coverage);
      if (coverageEntry === undefined)
        fail(
          `finding ${observation.id} references absent coverage ${configFinding.coverage}`,
        );
      const { record, document: coverageDocument } = coverageEntry;
      if (record.packageName !== document.packageName)
        fail(`${observation.id}: coverage package does not match observation`);
      if (
        record.appliesToVersions !== 'all-declared' &&
        !record.appliesToVersions.includes(document.versionName)
      )
        fail(
          `${observation.id}: coverage does not apply to ${document.versionName}`,
        );
      const coverageAccepted = acceptedRecordIds(coverageDocument.decisions);
      requireAccepted(
        coverageDocument.decisions,
        record.id,
        record.scopeFingerprint,
        record.id,
      );
      if (
        record.supersededBy !== null &&
        coverageAccepted.has(record.supersededBy)
      )
        fail(`${record.id}: superseded by an accepted later coverage record`);
      if (record.channel !== config.release.channel)
        fail(`${record.id}: coverage channel does not match the release`);
      if (record.bundleVersion !== config.release.bundleVersion)
        fail(`${record.id}: coverage bundleVersion does not match the release`);
      if (record.metadataSha256 !== config.release.metadataSha256)
        fail(
          `${record.id}: coverage metadata digest does not match the release`,
        );
      if (record.sourceRevision !== config.release.sourceRevision)
        fail(
          `${record.id}: coverage sourceRevision does not match the release`,
        );
      if (record.closureFingerprint !== config.release.closureFingerprint)
        fail(`${record.id}: coverage closure does not match the release`);
      try {
        checkCoverageInputs(record, {
          metadataBytes: metadataFile.bytes,
          sourceRevision: config.release.sourceRevision,
          closureFingerprint: config.release.closureFingerprint,
          targetVersion: document.versionName,
        });
      } catch (error) {
        return fail(
          `${record.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      if (configFinding.patchName === null)
        fail(`${record.id}: patchName is required for a covered finding`);
      if (configFinding.patchName !== record.patchId)
        fail(`${record.id}: patchName does not match the bound coverage patch`);
      coverageView = {
        patch: {
          // patches-list.json exposes no stable patch identifier. A null join
          // is explicit and lets the site resolve the unique package-scoped
          // display name rather than inventing an identifier here.
          patchId: null,
          name: record.patchId,
          optionPredicate: predicateRecord(record.optionPredicate),
        },
        status: record.coverage,
        targetedCategories: [...record.targetedCategories].sort(compareUtf8),
        verification: record.verification,
      };
    }

    const citations = [...configFinding.evidence.citations].sort((a, b) =>
      compareUtf8(a.id, b.id),
    );
    if (
      new Set(citations.map((citation) => citation.id)).size !==
      citations.length
    )
      fail(`${observation.id}: citation ids must be unique`);
    const evidenceIds = citations
      .map((citation) => citation.id)
      .sort(compareUtf8);

    if (
      configFinding.attestation.reviewedDatasetCommit !==
      config.dataset.revision.commit
    )
      fail(
        `${observation.id}: reviewer attestation is stale for this revision`,
      );

    const expected = {
      principal: configFinding.attestation.reviewerId,
      taskKey: configFinding.attestation.expected.taskKey,
      recordId: configFinding.coverage ?? observation.id,
      scopeFingerprint:
        configFinding.coverage === null
          ? observation.scopeFingerprint
          : index.coverage.get(configFinding.coverage)!.record.scopeFingerprint,
      packetSha256: configFinding.attestation.expected.packetSha256,
      proposalSha256: configFinding.attestation.expected.proposalSha256,
      evidenceIds,
      modelId: configFinding.attestation.expected.modelId,
      configSha256: configFinding.attestation.expected.configSha256,
      promptPolicySha256: configFinding.attestation.expected.promptPolicySha256,
      schemaPolicySha256: configFinding.attestation.expected.schemaPolicySha256,
      toolPolicySha256: configFinding.attestation.expected.toolPolicySha256,
      providerId: configFinding.attestation.expected.providerId,
    };

    let check: ReviewerSignatureCheck;
    try {
      check = verifyReviewerAttestation(
        configFinding.attestation.envelope,
        policy,
        expected,
        config.now,
      );
    } catch (error) {
      return fail(
        `${observation.id}: reviewer attestation did not verify: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (check.verdict !== 'accept')
      fail(
        `${observation.id}: reviewer verdict is ${check.verdict}, not accept`,
      );
    let payload: ReviewerAttestationPayload;
    try {
      payload = validateReviewerAttestationPayload(
        configFinding.attestation.envelope.payload,
      );
    } catch (error) {
      return fail(
        `${observation.id}: reviewer attestation payload is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const gate2 = authorizeReviewerDecision(payload, gate2Records, {
      datasetRevision: config.dataset.revision.commit,
      now: config.now,
    });
    if (gate2.status !== 'authorized')
      fail(
        `${observation.id}: Gate 2 did not authorize the finding: ${gate2.reasons.join('; ')}`,
      );
    if (gate2.reviewerPrincipal !== check.principal)
      fail(`${observation.id}: Gate 2 reviewer identity does not match Gate 1`);
    const decidedAt = payload.issuedAt;

    const versionCode =
      observation.artifact === null
        ? document.versionCode
        : observation.artifact.versionCode;
    const variant =
      observation.artifact === null ? null : observation.artifact.variant;

    findings.push({
      id: observation.id,
      packageName: document.packageName,
      version: document.versionName,
      versionCode,
      variant,
      implementation,
      presence: observation.presence,
      evidence: {
        scope: configFinding.evidence.scope,
        citations,
      },
      coverage: coverageView,
      review: {
        status: 'authenticated-independent',
        authenticated: true,
        independent: true,
        reviewerId: check.principal,
        reviewedDatasetCommit: config.dataset.revision.commit,
        decidedAt,
        attestationSha256: sha256(
          canonicalJson(configFinding.attestation.envelope),
        ),
      },
      redaction: {
        status: 'complete',
        manifestSha256: config.redaction.manifestSha256,
      },
    });
  }

  findings.sort((a, b) => compareUtf8(a.id, b.id));

  const exportValue: PublicResearchExport = {
    schemaVersion: INSIGHTS_PUBLIC_SCHEMA_VERSION,
    kind: INSIGHTS_PUBLIC_KIND,
    dataset: {
      revision: {
        commit: config.dataset.revision.commit,
        digest: digests.revision,
      },
      digests: {
        observations: digests.observations,
        coverage: digests.coverage,
        registry: digests.registry,
        manifest: digests.manifest,
      },
    },
    bundle: {
      version: config.release.bundleVersion,
      digest: config.release.bundleDigest,
      channel: config.release.channel,
      published: true,
      verified: true,
    },
    methodology: {
      url: config.methodology.url,
      version: config.methodology.version,
    },
    redaction: {
      status: 'complete',
      manifestSha256: config.redaction.manifestSha256,
      policyVersion: config.redaction.policyVersion,
    },
    findings,
  };

  checkRedaction(manifest, exportValue);
  assertSafePublicText(exportValue, 'export');
  const validation = validatePublicResearchExport(exportValue);
  if (!validation.ok)
    fail(
      `export does not satisfy the public contract (${validation.code}): ${validation.problems.join('; ')}`,
    );

  const outputPath = assertSafeOutputPath(options.outputPath, {
    configPath: configFile.path,
    protectedPaths: [gate2File.path, manifestFile.path, metadataFile.path],
    repositoryRoot: repository.repositoryRoot,
    datasetRoot: repository.datasetRoot,
  });
  const json = canonicalJson(exportValue);
  writeAtomic(outputPath, json);
  return {
    outputPath,
    sha256: sha256(json),
    findings: exportValue.findings.length,
  };
}

const usage = `Usage: bun scripts/insights/public-export.ts --config <path> --output <path>

  --config <path>   Protected export configuration (required)
  --output <path>   Explicit output file outside the site and dataset trees
  --help            Show this help

No default paths are used. The producer performs local Git reads and no network,
provider, model or credential access. It writes nothing until every gate passes.`;

function parseArguments(argv: string[]): {
  configPath: string;
  outputPath: string;
} {
  let configPath: string | undefined;
  let outputPath: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    if (argument === '--config' || argument === '--output') {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--'))
        fail(`${argument} requires a path`);
      if (argument === '--config') configPath = value;
      else outputPath = value;
      continue;
    }
    fail(`unknown argument ${argument}`);
  }
  if (configPath === undefined || outputPath === undefined)
    fail('both --config and --output are required');
  return { configPath, outputPath };
}

if (import.meta.main) {
  try {
    const result = producePublicInsightsExport(
      parseArguments(process.argv.slice(2)),
    );
    console.log(
      canonicalJson({
        outputPath: result.outputPath,
        sha256: result.sha256,
        findings: result.findings,
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
