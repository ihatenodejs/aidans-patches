import type { App, Patch } from './types';

/**
 * Versioned, sanitized public research export consumed by the site data layer.
 *
 * The producer lives outside the site. This module never selects a dataset
 * revision, fetches a branch head, or reads `insights/` records. It accepts only
 * a complete export whose protected revision, stable bundle identity, review
 * authentication markers and redaction manifest have already been established
 * by the publication boundary. Anything malformed, contradictory or unbound
 * fails closed.
 */
export const INSIGHTS_PUBLIC_SCHEMA_VERSION = 1 as const;
export const INSIGHTS_PUBLIC_KIND = 'insights-public-research' as const;

export type Category =
  | 'analytics'
  | 'diagnostics'
  | 'advertising'
  | 'attribution'
  | 'identifiers'
  | 'marketing'
  | 'consent'
  | 'integrity'
  | 'other';

export type Presence =
  | 'documented'
  | 'static-detected'
  | 'runtime-observed'
  | 'not-detected-in-scope'
  | 'unknown';

export type CoverageLevel =
  'targeted' | 'partial' | 'not-addressed' | 'unknown';

export type Verification =
  'documented' | 'application-tested' | 'scoped-behavior-tested' | 'unknown';

export type EvidenceKind =
  | 'documented-source'
  | 'git-history'
  | 'artifact-static'
  | 'artifact-dynamic'
  | 'device-observation'
  | 'patch-verification'
  | 'review-decision';

export type EvidenceScope = 'documented' | 'static' | 'runtime' | 'unknown';
export type Party = 'first-party' | 'third-party' | 'unknown';
export type ReviewStatus =
  | 'authenticated-independent'
  | 'unauthenticated'
  | 'self-asserted'
  | 'forged'
  | 'stale'
  | 'expired';

export type OptionValue = string | number | boolean;

export interface PublicDatasetRevision {
  readonly commit: string;
  readonly digest: string;
}

export interface PublicDatasetDigests {
  readonly observations: string;
  readonly coverage: string;
  readonly registry: string;
  readonly manifest: string;
}

export interface PublicBundleIdentity {
  readonly version: string;
  /** Digest of the exact published stable bundle. */
  readonly digest: string;
  readonly channel: 'stable';
  // Assigned by the publication boundary. This layer cannot verify release
  // artifacts or signatures and only refuses exports that do not assert both.
  readonly published: true;
  readonly verified: true;
}

export interface PublicMethodology {
  readonly url: string;
  readonly version: string;
}

export interface PublicRedactionManifest {
  readonly status: 'complete';
  readonly manifestSha256: string;
  readonly policyVersion: string;
}

export interface PublicEvidenceCitation {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly url: string;
  readonly label: string;
}

export interface PublicImplementation {
  readonly id: string;
  readonly name: string;
  readonly provider: string | null;
  readonly category: Category;
  readonly party: Party;
}

export interface PublicPatchReference {
  /** Stable patch identity; null is only for an explicitly unresolved join. */
  readonly patchId: string | null;
  readonly name: string;
  /** Null is the compiled default predicate, never "no configuration". */
  readonly optionPredicate: Readonly<Record<string, OptionValue>> | null;
}

export interface PublicFindingReview {
  /**
   * Set by the trusted review boundary. The site enforces this marker, the
   * flags and the revision binding; it does not authenticate reviewers itself.
   */
  readonly status: ReviewStatus;
  readonly authenticated: boolean;
  readonly independent: boolean;
  readonly reviewerId: string | null;
  /** Revision the independent review was bound to. */
  readonly reviewedDatasetCommit: string | null;
  readonly decidedAt: string | null;
  readonly attestationSha256: string | null;
}

export interface PublicFindingRedaction {
  readonly status: 'complete' | 'failed';
  readonly manifestSha256: string | null;
}

export interface PublicResearchFinding {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly versionCode: number | null;
  readonly variant: string | null;
  readonly implementation: PublicImplementation | null;
  readonly presence: Presence;
  readonly evidence: {
    readonly scope: EvidenceScope;
    readonly citations: readonly PublicEvidenceCitation[];
  };
  readonly coverage: {
    readonly patch: PublicPatchReference | null;
    readonly status: CoverageLevel;
    readonly targetedCategories: readonly Category[];
    readonly verification: Verification;
  };
  readonly review: PublicFindingReview;
  readonly redaction: PublicFindingRedaction;
}

export interface PublicResearchExport {
  readonly schemaVersion: 1;
  readonly kind: 'insights-public-research';
  readonly dataset: {
    readonly revision: PublicDatasetRevision;
    readonly digests: PublicDatasetDigests;
  };
  readonly bundle: PublicBundleIdentity;
  readonly methodology: PublicMethodology;
  readonly redaction: PublicRedactionManifest;
  readonly findings: readonly PublicResearchFinding[];
}

/**
 * External facts the publication boundary is expected to pin separately from
 * the export. Supplying them makes this layer reject a well-formed export that
 * does not match the selected revision or already-published stable bundle.
 */
export interface PublicResearchExpectation {
  readonly datasetRevision?: string;
  readonly datasetDigest?: string;
  readonly bundle?: {
    readonly version: string;
    readonly digest: string;
    readonly channel: string;
  };
}

export type InsightsUnavailableCode =
  | 'invalid-document'
  | 'unsupported-schema-version'
  | 'invalid-dataset-revision'
  | 'dataset-revision-mismatch'
  | 'invalid-bundle-identity'
  | 'bundle-identity-mismatch'
  | 'channel-not-stable'
  | 'bundle-not-published'
  | 'bundle-not-verified'
  | 'missing-redaction'
  | 'redaction-failed'
  | 'unsafe-url'
  | 'duplicate-finding';

export type PublicResearchValidation =
  | { readonly ok: true; readonly data: PublicResearchExport }
  | {
      readonly ok: false;
      readonly code: InsightsUnavailableCode;
      readonly message: string;
      readonly problems: readonly string[];
    };

export type InsightsResearchState =
  'observed' | 'withheld' | 'partial' | 'missing';

export type InsightsTargetSupport = 'supported' | 'historical' | 'unknown';

export type WithheldReason =
  | 'unauthenticated'
  | 'self-asserted'
  | 'reviewer-forged'
  | 'stale'
  | 'expired'
  | 'review-binding-mismatch'
  | 'redaction-failed'
  | 'redaction-manifest-mismatch';

export interface CoverageCounts {
  readonly targeted: number;
  readonly partial: number;
  readonly notAddressed: number;
  readonly unknown: number;
  readonly total: number;
}

export interface OptionMatchCounts {
  readonly matched: number;
  readonly unmatched: number;
  readonly unknown: number;
}

export interface PresenceCounts {
  readonly documented: number;
  readonly 'static-detected': number;
  readonly 'runtime-observed': number;
  readonly 'not-detected-in-scope': number;
  readonly unknown: number;
}

/**
 * Counts derived only from accepted findings. `null` on a view means research
 * is missing or withheld; it is never a zero-filled absence claim.
 */
export interface ObservationDenominators {
  readonly acceptedFindings: number;
  readonly knownImplementationObservations: number;
  readonly unknownImplementationObservations: number;
  readonly unknownProviderObservations: number;
  readonly distinctImplementations: number;
  readonly distinctProviders: number;
  /** Distinct apps represented by these observations, not traffic. */
  readonly distinctApps: number;
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
  readonly optionMatches: OptionMatchCounts | null;
}

export interface WithheldSummary {
  readonly total: number;
  readonly byReason: Partial<Record<WithheldReason, number>>;
}

export interface InsightsFindingView {
  readonly id: string;
  readonly packageName: string;
  readonly appId: string | null;
  readonly appName: string;
  readonly version: string;
  readonly versionCode: number | null;
  readonly variant: string | null;
  readonly implementation: PublicImplementation | null;
  readonly presence: Presence;
  readonly evidence: PublicResearchFinding['evidence'];
  readonly coverage: {
    readonly patch: PublicPatchReference | null;
    readonly patchResolved: boolean;
    /** Declared option predicate vs the caller's selection; never traffic. */
    readonly optionMatch: boolean | 'unknown' | null;
    readonly status: CoverageLevel;
    readonly targetedCategories: readonly Category[];
    readonly verification: Verification;
  };
  readonly review: {
    readonly status: 'authenticated-independent';
    readonly reviewerId: string;
    readonly decidedAt: string;
    readonly attestationSha256: string;
    readonly reviewedDatasetCommit: string;
  };
  readonly redaction: {
    readonly status: 'complete';
    readonly manifestSha256: string;
  };
}

export interface InsightsArtifactView {
  readonly variant: string | null;
  readonly versionCode: number | null;
  readonly declaredVersionCode: number | null;
  /** Null means the mapping or the finding's code is unknown, not a mismatch. */
  readonly versionCodeMatch: boolean | null;
  readonly declared: boolean;
  readonly findings: readonly InsightsFindingView[];
  readonly denominators: ObservationDenominators | null;
  readonly withheld: number;
  readonly researchState: InsightsResearchState;
}

export interface InsightsVariantView {
  readonly variant: string | null;
  readonly artifacts: readonly InsightsArtifactView[];
  readonly selectedVersionCode: number | null;
  readonly findings: readonly InsightsFindingView[];
  readonly denominators: ObservationDenominators | null;
  readonly withheld: number;
  readonly researchState: InsightsResearchState;
}

export interface InsightsVersionView {
  readonly version: string;
  readonly support: InsightsTargetSupport;
  readonly declaredVersionCodes: Readonly<Record<string, number>> | null;
  readonly variants: readonly InsightsVariantView[];
  readonly selectedVariant: string | null;
  readonly selectedVersionCode: number | null;
  readonly findings: readonly InsightsFindingView[];
  readonly denominators: ObservationDenominators | null;
  readonly withheld: number;
  readonly researchState: InsightsResearchState;
}

export interface InsightsAppView {
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
  readonly appIconColor: string | null;
  readonly supported: boolean;
  readonly versions: readonly InsightsVersionView[];
  readonly selectedVersion: string | null;
  readonly selectedVariant: string | null;
  readonly selectedVersionCode: number | null;
  readonly findings: readonly InsightsFindingView[];
  readonly denominators: ObservationDenominators | null;
  readonly withheld: number;
  readonly researchState: InsightsResearchState;
}

export interface ImplementationSummary {
  readonly id: string;
  readonly name: string;
  readonly provider: string | null;
  readonly category: Category;
  readonly party: Party;
  readonly observationCount: number;
  /** Distinct apps documenting this implementation, not traffic prevalence. */
  readonly distinctAppCount: number;
  readonly distinctVersionCount: number;
  readonly packageNames: readonly string[];
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
}

export interface InsightsPublicMetadata {
  readonly schemaVersion: 1;
  readonly dataset: PublicResearchExport['dataset'];
  readonly bundle: PublicBundleIdentity;
  readonly methodology: PublicMethodology;
  readonly redaction: PublicRedactionManifest;
}

export interface InsightsAvailableView {
  readonly status: 'available';
  readonly isEmpty: boolean;
  readonly metadata: InsightsPublicMetadata;
  readonly apps: readonly InsightsAppView[];
  readonly implementations: readonly ImplementationSummary[];
  readonly denominators: ObservationDenominators | null;
  readonly withheld: WithheldSummary;
}

export interface InsightsUnavailableView {
  readonly status: 'unavailable';
  readonly code: InsightsUnavailableCode;
  readonly reason: string;
  readonly problems: readonly string[];
}

export type InsightsView = InsightsAvailableView | InsightsUnavailableView;

export interface InsightsMetadata {
  readonly apps: readonly App[];
  readonly patches: readonly Patch[];
}

export interface InsightsSelection {
  /** packageName -> exact version. */
  readonly versions?: Readonly<Record<string, string>>;
  /** `insightsVersionKey(packageName, version)` -> variant (null is base). */
  readonly variants?: Readonly<Record<string, string | null>>;
  /** `insightsVersionKey(packageName, version)` -> exact version code. */
  readonly versionCodes?: Readonly<Record<string, number | null>>;
  /** Patch name -> declared option values. Missing keys use declared defaults. */
  readonly patchOptions?: Readonly<
    Record<string, Readonly<Record<string, OptionValue>>>
  >;
}

export interface InsightsDownloads {
  readonly json: string;
  readonly csv: string;
}

export function insightsVersionKey(
  packageName: string,
  version: string,
): string {
  return `${packageName}\u0000${version}`;
}

const FULL_REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const STABLE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._:~-]*$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (
      code <= 0x1f ||
      code === 0x7f ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      return true;
  }
  return false;
}

function hasLeadingFormula(value: string): boolean {
  for (const character of value.normalize('NFKC')) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20) continue;
    return (
      character === '=' ||
      character === '+' ||
      character === '-' ||
      character === '@'
    );
  }
  return false;
}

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
const PRESENCES: readonly Presence[] = [
  'documented',
  'static-detected',
  'runtime-observed',
  'not-detected-in-scope',
  'unknown',
];
const COVERAGE: readonly CoverageLevel[] = [
  'targeted',
  'partial',
  'not-addressed',
  'unknown',
];
const VERIFICATIONS: readonly Verification[] = [
  'documented',
  'application-tested',
  'scoped-behavior-tested',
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
const EVIDENCE_SCOPES: readonly EvidenceScope[] = [
  'documented',
  'static',
  'runtime',
  'unknown',
];
const PARTIES: readonly Party[] = ['first-party', 'third-party', 'unknown'];
const REVIEW_STATUSES: readonly ReviewStatus[] = [
  'authenticated-independent',
  'unauthenticated',
  'self-asserted',
  'forged',
  'stale',
  'expired',
];

class ContractError extends Error {
  constructor(
    readonly code: InsightsUnavailableCode,
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = 'ContractError';
  }
}

function invalid(
  code: InsightsUnavailableCode,
  path: string,
  message: string,
): never {
  throw new ContractError(code, path, message);
}

function objectAt(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    invalid('invalid-document', path, 'must be an object');
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key))
      invalid(
        'invalid-document',
        `${path}.${key}`,
        'is not part of the sanitized public contract',
      );
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(value, key))
      invalid('invalid-document', `${path}.${key}`, 'is required');
  }
}

function stringAt(
  value: Record<string, unknown>,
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
    invalid('invalid-document', `${path}.${key}`, 'must be a string');
  const min = options.min ?? 1;
  const max = options.max ?? 500;
  if (raw.length < min || raw.length > max)
    invalid(
      'invalid-document',
      `${path}.${key}`,
      `must contain between ${min} and ${max} characters`,
    );
  if (hasControlCharacters(raw))
    invalid(
      'invalid-document',
      `${path}.${key}`,
      'must not contain control or bidirectional characters',
    );
  if (options.pattern !== undefined && !options.pattern.test(raw))
    invalid('invalid-document', `${path}.${key}`, 'has an invalid format');
  return raw;
}

function booleanAt(
  value: Record<string, unknown>,
  key: string,
  path: string,
): boolean {
  const raw = value[key];
  if (typeof raw !== 'boolean')
    invalid('invalid-document', `${path}.${key}`, 'must be a boolean');
  return raw;
}

function enumAt<T extends string>(
  value: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
): T {
  const raw = value[key];
  if (typeof raw !== 'string' || !allowed.includes(raw as T))
    invalid('invalid-document', `${path}.${key}`, 'has an unsupported value');
  return raw as T;
}

function integerAt(
  value: Record<string, unknown>,
  key: string,
  path: string,
): number | null {
  const raw = value[key];
  if (raw === null) return null;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > Number.MAX_SAFE_INTEGER
  )
    invalid(
      'invalid-document',
      `${path}.${key}`,
      'must be a non-negative integer or null',
    );
  return raw;
}

/**
 * Accepts only absolute HTTPS URLs or root-relative site paths. Protocol
 * relative, credentialed, control-character and parent-traversal URLs fail.
 */
export function isSafePublicUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048)
    return false;
  if (hasControlCharacters(value) || /[\s\\]/.test(value)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  if (hasControlCharacters(decoded) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded))
    return false;

  if (value.startsWith('/')) {
    if (value.startsWith('//')) return false;
    for (const segment of value.split('/')) {
      if (segment === '.' || segment === '..') return false;
    }
    return true;
  }

  if (!/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

function safeUrlAt(
  value: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const raw = value[key];
  if (!isSafePublicUrl(raw))
    invalid('unsafe-url', `${path}.${key}`, 'must be a safe public URL');
  return raw;
}

const EXPORT_KEYS = [
  'schemaVersion',
  'kind',
  'dataset',
  'bundle',
  'methodology',
  'redaction',
  'findings',
] as const;
const DATASET_KEYS = ['revision', 'digests'] as const;
const REVISION_KEYS = ['commit', 'digest'] as const;
const DIGEST_KEYS = [
  'observations',
  'coverage',
  'registry',
  'manifest',
] as const;
const BUNDLE_KEYS = [
  'version',
  'digest',
  'channel',
  'published',
  'verified',
] as const;
const METHODOLOGY_KEYS = ['url', 'version'] as const;
const REDACTION_KEYS = ['status', 'manifestSha256', 'policyVersion'] as const;
const FINDING_KEYS = [
  'id',
  'packageName',
  'version',
  'versionCode',
  'variant',
  'implementation',
  'presence',
  'evidence',
  'coverage',
  'review',
  'redaction',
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
const COVERAGE_KEYS = [
  'patch',
  'status',
  'targetedCategories',
  'verification',
] as const;
const PATCH_KEYS = ['patchId', 'name', 'optionPredicate'] as const;
const REVIEW_KEYS = [
  'status',
  'authenticated',
  'independent',
  'reviewerId',
  'reviewedDatasetCommit',
  'decidedAt',
  'attestationSha256',
] as const;
const FINDING_REDACTION_KEYS = ['status', 'manifestSha256'] as const;

function parseRevision(value: unknown, path: string): PublicDatasetRevision {
  const revision = objectAt(value, path);
  exactKeys(revision, REVISION_KEYS, path);
  const commit = revision.commit;
  if (typeof commit !== 'string' || !FULL_REVISION.test(commit))
    invalid(
      'invalid-dataset-revision',
      `${path}.commit`,
      'must be a full lowercase commit id',
    );
  const digest = stringAt(revision, 'digest', path, {
    min: 64,
    max: 64,
    pattern: SHA256,
  });
  return { commit, digest: digest! };
}

function parseOptionPredicate(
  value: unknown,
  path: string,
): Readonly<Record<string, OptionValue>> | null {
  if (value === null) return null;
  const predicate = objectAt(value, path);
  const normalized: Record<string, OptionValue> = {};
  const keys = Object.keys(predicate).sort(compareUtf8);
  if (keys.length === 0)
    invalid('invalid-document', path, 'must not be an empty predicate');
  for (const key of keys) {
    if (!IDENTIFIER.test(key))
      invalid('invalid-document', `${path}.${key}`, 'has an invalid key');
    const raw = predicate[key];
    if (
      typeof raw !== 'string' &&
      typeof raw !== 'boolean' &&
      (typeof raw !== 'number' || !Number.isFinite(raw))
    )
      invalid(
        'invalid-document',
        `${path}.${key}`,
        'must be a string, finite number or boolean',
      );
    if (typeof raw === 'string') {
      if (raw.length === 0 || raw.length > 200 || hasControlCharacters(raw))
        invalid('invalid-document', `${path}.${key}`, 'has an invalid value');
    }
    normalized[key] = raw;
  }
  return normalized;
}

function parseImplementation(
  value: unknown,
  path: string,
): PublicImplementation | null {
  if (value === null) return null;
  const implementation = objectAt(value, path);
  exactKeys(implementation, IMPLEMENTATION_KEYS, path);
  return {
    id: stringAt(implementation, 'id', path, {
      max: 128,
      pattern: IDENTIFIER,
    })!,
    name: stringAt(implementation, 'name', path, { max: 200 })!,
    provider: stringAt(implementation, 'provider', path, {
      max: 200,
      nullable: true,
    }),
    category: enumAt(implementation, 'category', path, CATEGORIES),
    party: enumAt(implementation, 'party', path, PARTIES),
  };
}

function parseCitation(value: unknown, path: string): PublicEvidenceCitation {
  const citation = objectAt(value, path);
  exactKeys(citation, CITATION_KEYS, path);
  return {
    id: stringAt(citation, 'id', path, { max: 128, pattern: IDENTIFIER })!,
    kind: enumAt(citation, 'kind', path, EVIDENCE_KINDS),
    url: safeUrlAt(citation, 'url', path),
    label: stringAt(citation, 'label', path, { max: 500 })!,
  };
}

function parseEvidence(
  value: unknown,
  path: string,
): PublicResearchFinding['evidence'] {
  const evidence = objectAt(value, path);
  exactKeys(evidence, EVIDENCE_KEYS, path);
  const citations = evidence.citations;
  if (!Array.isArray(citations))
    invalid('invalid-document', `${path}.citations`, 'must be an array');
  if (citations.length === 0 || citations.length > 64)
    invalid(
      'invalid-document',
      `${path}.citations`,
      'must contain between 1 and 64 citations',
    );
  const seen = new Set<string>();
  const normalized = citations.map((citation, index) => {
    const parsed = parseCitation(citation, `${path}.citations[${index}]`);
    if (seen.has(parsed.id))
      invalid(
        'invalid-document',
        `${path}.citations[${index}].id`,
        'must be unique within the finding',
      );
    seen.add(parsed.id);
    return parsed;
  });
  normalized.sort((a, b) => compareUtf8(a.id, b.id));
  return {
    scope: enumAt(evidence, 'scope', path, EVIDENCE_SCOPES),
    citations: normalized,
  };
}

function parseCoverage(
  value: unknown,
  path: string,
): PublicResearchFinding['coverage'] {
  const coverage = objectAt(value, path);
  exactKeys(coverage, COVERAGE_KEYS, path);
  let patch: PublicPatchReference | null = null;
  if (coverage.patch !== null) {
    const reference = objectAt(coverage.patch, `${path}.patch`);
    exactKeys(reference, PATCH_KEYS, `${path}.patch`);
    patch = {
      patchId: stringAt(reference, 'patchId', `${path}.patch`, {
        max: 128,
        pattern: IDENTIFIER,
        nullable: true,
      }),
      name: stringAt(reference, 'name', `${path}.patch`, { max: 200 })!,
      optionPredicate: parseOptionPredicate(
        reference.optionPredicate,
        `${path}.patch.optionPredicate`,
      ),
    };
  }
  const categories = coverage.targetedCategories;
  if (!Array.isArray(categories))
    invalid(
      'invalid-document',
      `${path}.targetedCategories`,
      'must be an array',
    );
  const normalizedCategories: Category[] = [];
  for (const [index, category] of categories.entries()) {
    if (
      typeof category !== 'string' ||
      !CATEGORIES.includes(category as Category)
    )
      invalid(
        'invalid-document',
        `${path}.targetedCategories[${index}]`,
        'has an unsupported value',
      );
    normalizedCategories.push(category as Category);
  }
  normalizedCategories.sort(compareUtf8);
  return {
    patch,
    status: enumAt(coverage, 'status', path, COVERAGE),
    targetedCategories: [...new Set(normalizedCategories)],
    verification: enumAt(coverage, 'verification', path, VERIFICATIONS),
  };
}

function parseReview(value: unknown, path: string): PublicFindingReview {
  const review = objectAt(value, path);
  exactKeys(review, REVIEW_KEYS, path);
  return {
    status: enumAt(review, 'status', path, REVIEW_STATUSES),
    authenticated: booleanAt(review, 'authenticated', path),
    independent: booleanAt(review, 'independent', path),
    reviewerId: stringAt(review, 'reviewerId', path, {
      max: 200,
      nullable: true,
    }),
    reviewedDatasetCommit: stringAt(review, 'reviewedDatasetCommit', path, {
      min: 40,
      max: 40,
      pattern: FULL_REVISION,
      nullable: true,
    }),
    decidedAt: stringAt(review, 'decidedAt', path, {
      min: 20,
      max: 30,
      pattern: TIMESTAMP,
      nullable: true,
    }),
    attestationSha256: stringAt(review, 'attestationSha256', path, {
      min: 64,
      max: 64,
      pattern: SHA256,
      nullable: true,
    }),
  };
}

function parseFindingRedaction(
  value: unknown,
  path: string,
): PublicFindingRedaction {
  const redaction = objectAt(value, path);
  exactKeys(redaction, FINDING_REDACTION_KEYS, path);
  const status = redaction.status;
  if (status !== 'complete' && status !== 'failed')
    invalid('invalid-document', `${path}.status`, 'has an unsupported value');
  return {
    status,
    manifestSha256: stringAt(redaction, 'manifestSha256', path, {
      min: 64,
      max: 64,
      pattern: SHA256,
      nullable: true,
    }),
  };
}

function parseFinding(value: unknown, path: string): PublicResearchFinding {
  const finding = objectAt(value, path);
  exactKeys(finding, FINDING_KEYS, path);
  const versionCode = integerAt(finding, 'versionCode', path);
  const variant = stringAt(finding, 'variant', path, {
    max: 200,
    nullable: true,
  });
  return {
    id: stringAt(finding, 'id', path, {
      max: 493,
      pattern: FINDING_ID,
    })!,
    packageName: stringAt(finding, 'packageName', path, {
      max: 255,
      pattern: PACKAGE_NAME,
    })!,
    version: stringAt(finding, 'version', path, { max: 200 })!,
    versionCode,
    variant,
    implementation: parseImplementation(
      finding.implementation,
      `${path}.implementation`,
    ),
    presence: enumAt(finding, 'presence', path, PRESENCES),
    evidence: parseEvidence(finding.evidence, `${path}.evidence`),
    coverage: parseCoverage(finding.coverage, `${path}.coverage`),
    review: parseReview(finding.review, `${path}.review`),
    redaction: parseFindingRedaction(finding.redaction, `${path}.redaction`),
  };
}

function parseExport(input: unknown): PublicResearchExport {
  const root = objectAt(input, '$');
  if (!Object.prototype.hasOwnProperty.call(root, 'redaction'))
    invalid('missing-redaction', '$.redaction', 'is required');
  exactKeys(root, EXPORT_KEYS, '$');

  const schemaVersion = root.schemaVersion;
  if (schemaVersion !== INSIGHTS_PUBLIC_SCHEMA_VERSION)
    invalid(
      typeof schemaVersion === 'number'
        ? 'unsupported-schema-version'
        : 'invalid-document',
      '$.schemaVersion',
      'must equal the supported public research schema version',
    );
  if (root.kind !== INSIGHTS_PUBLIC_KIND)
    invalid('invalid-document', '$.kind', 'has an unsupported kind');

  const dataset = objectAt(root.dataset, '$.dataset');
  exactKeys(dataset, DATASET_KEYS, '$.dataset');
  const revision = parseRevision(dataset.revision, '$.dataset.revision');
  const digestsObject = objectAt(dataset.digests, '$.dataset.digests');
  exactKeys(digestsObject, DIGEST_KEYS, '$.dataset.digests');
  const digests: PublicDatasetDigests = {
    observations: stringAt(digestsObject, 'observations', '$.dataset.digests', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
    coverage: stringAt(digestsObject, 'coverage', '$.dataset.digests', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
    registry: stringAt(digestsObject, 'registry', '$.dataset.digests', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
    manifest: stringAt(digestsObject, 'manifest', '$.dataset.digests', {
      min: 64,
      max: 64,
      pattern: SHA256,
    })!,
  };

  const bundleObject = objectAt(root.bundle, '$.bundle');
  exactKeys(bundleObject, BUNDLE_KEYS, '$.bundle');
  const bundleVersion = stringAt(bundleObject, 'version', '$.bundle', {
    max: 200,
  })!;
  if (!STABLE_VERSION.test(bundleVersion))
    invalid(
      'invalid-bundle-identity',
      '$.bundle.version',
      'must be an exact stable semantic version',
    );
  const bundleDigest = stringAt(bundleObject, 'digest', '$.bundle', {
    min: 64,
    max: 64,
    pattern: SHA256,
  })!;
  const channel = stringAt(bundleObject, 'channel', '$.bundle', {
    max: 32,
  })!;
  if (channel !== 'stable')
    invalid(
      'channel-not-stable',
      '$.bundle.channel',
      'public research requires the stable channel',
    );
  if (bundleObject.published !== true)
    invalid(
      'bundle-not-published',
      '$.bundle.published',
      'the stable bundle must already be published',
    );
  if (bundleObject.verified !== true)
    invalid(
      'bundle-not-verified',
      '$.bundle.verified',
      'the stable bundle must already be verified',
    );
  const bundle: PublicBundleIdentity = {
    version: bundleVersion,
    digest: bundleDigest,
    channel: 'stable',
    published: true,
    verified: true,
  };

  const methodologyObject = objectAt(root.methodology, '$.methodology');
  exactKeys(methodologyObject, METHODOLOGY_KEYS, '$.methodology');
  const methodology: PublicMethodology = {
    url: safeUrlAt(methodologyObject, 'url', '$.methodology'),
    version: stringAt(methodologyObject, 'version', '$.methodology', {
      max: 200,
    })!,
  };

  const redactionObject = objectAt(root.redaction, '$.redaction');
  exactKeys(redactionObject, REDACTION_KEYS, '$.redaction');
  const redactionStatus = stringAt(redactionObject, 'status', '$.redaction', {
    max: 32,
  })!;
  if (redactionStatus !== 'complete')
    invalid(
      'redaction-failed',
      '$.redaction.status',
      'redaction must be complete before publication',
    );
  const manifestSha256 = stringAt(
    redactionObject,
    'manifestSha256',
    '$.redaction',
    { min: 64, max: 64, pattern: SHA256 },
  )!;
  const redaction: PublicRedactionManifest = {
    status: 'complete',
    manifestSha256,
    policyVersion: stringAt(redactionObject, 'policyVersion', '$.redaction', {
      max: 200,
    })!,
  };

  const rawFindings = root.findings;
  if (!Array.isArray(rawFindings))
    invalid('invalid-document', '$.findings', 'must be an array');
  if (rawFindings.length > 100_000)
    invalid('invalid-document', '$.findings', 'contains too many records');
  const findings: PublicResearchFinding[] = [];
  const byId = new Map<string, string>();
  for (const [index, raw] of rawFindings.entries()) {
    const parsed = parseFinding(raw, `$.findings[${index}]`);
    const canonical = canonicalJson(parsed);
    const prior = byId.get(parsed.id);
    if (prior !== undefined && prior !== canonical)
      invalid(
        'duplicate-finding',
        `$.findings[${index}].id`,
        'duplicates an id with different public content',
      );
    if (prior !== undefined) continue;
    byId.set(parsed.id, canonical);
    findings.push(parsed);
  }

  return {
    schemaVersion: INSIGHTS_PUBLIC_SCHEMA_VERSION,
    kind: INSIGHTS_PUBLIC_KIND,
    dataset: { revision, digests },
    bundle,
    methodology,
    redaction,
    findings,
  };
}

function expectExport(
  data: PublicResearchExport,
  expected?: PublicResearchExpectation,
): void {
  if (expected === undefined) return;
  if (
    (expected.datasetRevision !== undefined &&
      expected.datasetRevision !== data.dataset.revision.commit) ||
    (expected.datasetDigest !== undefined &&
      expected.datasetDigest !== data.dataset.revision.digest)
  )
    invalid(
      'dataset-revision-mismatch',
      '$.dataset.revision',
      'does not match the separately selected dataset revision',
    );
  if (expected.bundle !== undefined) {
    if (
      expected.bundle.version !== data.bundle.version ||
      expected.bundle.digest !== data.bundle.digest ||
      expected.bundle.channel !== data.bundle.channel
    )
      invalid(
        'bundle-identity-mismatch',
        '$.bundle',
        'does not match the expected stable bundle identity',
      );
  }
}

/**
 * Structural and identity validation. This authenticates nothing by itself: it
 * verifies that the sanitized export is complete, internally consistent, bound
 * to stable publication facts and compatible with any expected pointer.
 */
export function validatePublicResearchExport(
  input: unknown,
  expected?: PublicResearchExpectation,
): PublicResearchValidation {
  try {
    const data = parseExport(input);
    expectExport(data, expected);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof ContractError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        problems: [`${error.path}: ${error.message}`],
      };
    }
    return {
      ok: false,
      code: 'invalid-document',
      message: 'The research export could not be validated.',
      problems: [
        error instanceof Error ? error.message : 'Unknown validation error',
      ],
    };
  }
}

const utf8Encoder = new TextEncoder();

function compareUtf8(a: string, b: string): number {
  const left = utf8Encoder.encode(a);
  const right = utf8Encoder.encode(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return left.length - right.length;
}

function compareNullable(
  a: string | number | null,
  b: string | number | null,
): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return compareUtf8(String(a), String(b));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort(compareUtf8))
      result[key] = canonicalize(source[key]);
    return result;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function compareVersionNames(a: string, b: string): number {
  const left = a.split(/(\d+)/).filter((part) => part.length > 0);
  const right = b.split(/(\d+)/).filter((part) => part.length > 0);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index]!;
    const rightPart = right[index]!;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, '');
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, '');
      if (normalizedLeft.length !== normalizedRight.length)
        return normalizedLeft.length - normalizedRight.length;
      const compared = compareUtf8(normalizedLeft, normalizedRight);
      if (compared !== 0) return compared;
    } else {
      const compared = compareUtf8(leftPart, rightPart);
      if (compared !== 0) return compared;
    }
  }
  return left.length - right.length;
}

function withheldReason(
  finding: PublicResearchFinding,
  data: PublicResearchExport,
): WithheldReason | null {
  const { review, redaction } = finding;
  if (review.status !== 'authenticated-independent') {
    switch (review.status) {
      case 'unauthenticated':
        return 'unauthenticated';
      case 'self-asserted':
        return 'self-asserted';
      case 'forged':
        return 'reviewer-forged';
      case 'stale':
        return 'stale';
      case 'expired':
        return 'expired';
    }
  }
  if (
    !review.authenticated ||
    !review.independent ||
    review.reviewerId === null ||
    review.decidedAt === null ||
    review.attestationSha256 === null
  )
    return 'unauthenticated';
  if (review.reviewedDatasetCommit !== data.dataset.revision.commit)
    return 'review-binding-mismatch';
  if (redaction.status !== 'complete') return 'redaction-failed';
  if (redaction.manifestSha256 !== data.redaction.manifestSha256)
    return 'redaction-manifest-mismatch';
  return null;
}

type MutablePresenceCounts = {
  -readonly [K in keyof PresenceCounts]: number;
};
type MutableCoverageCounts = {
  -readonly [K in keyof CoverageCounts]: number;
};

function emptyPresenceCounts(): MutablePresenceCounts {
  return {
    documented: 0,
    'static-detected': 0,
    'runtime-observed': 0,
    'not-detected-in-scope': 0,
    unknown: 0,
  };
}

function emptyCoverageCounts(): MutableCoverageCounts {
  return { targeted: 0, partial: 0, notAddressed: 0, unknown: 0, total: 0 };
}

function incrementCoverage(
  coverage: MutableCoverageCounts,
  status: CoverageLevel,
): void {
  if (status === 'not-addressed') coverage.notAddressed += 1;
  else coverage[status] += 1;
  coverage.total += 1;
}

interface OptionResolution {
  readonly patch: Patch | null;
  readonly optionMatch: boolean | 'unknown' | null;
}

function resolvePatch(
  reference: PublicPatchReference | null,
  packageName: string,
  appId: string | null,
  metadata: InsightsMetadata,
): Patch | null {
  if (reference === null) return null;
  if (reference.patchId !== null)
    return (
      metadata.patches.find((patch) => patch.id === reference.patchId) ?? null
    );
  const candidates = metadata.patches.filter(
    (patch) => patch.name === reference.name,
  );
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  const appScoped = candidates.filter(
    (patch) =>
      (appId !== null && patch.compatibleAppIds.includes(appId)) ||
      patch.compatiblePackages.some(
        (entry) => entry.packageName === packageName,
      ),
  );
  return appScoped.length === 1 ? appScoped[0]! : null;
}

function matchesOptionPredicate(
  predicate: Readonly<Record<string, OptionValue>> | null,
  patch: Patch | null,
  selection: InsightsSelection,
): boolean | 'unknown' | null {
  if (predicate === null) return true;
  if (patch === null) return 'unknown';
  const overrides = selection.patchOptions?.[patch.name];
  let result: boolean | 'unknown' = true;
  for (const key of Object.keys(predicate).sort(compareUtf8)) {
    const declared = patch.options.find((option) => option.key === key);
    if (declared === undefined) return 'unknown';
    const expected = predicate[key]!;
    const selected =
      overrides !== undefined &&
      Object.prototype.hasOwnProperty.call(overrides, key)
        ? overrides[key]!
        : declared.default;
    const declaredValue =
      declared.type === 'boolean'
        ? typeof selected === 'boolean'
        : typeof selected === 'string';
    const expectedValue =
      declared.type === 'boolean'
        ? typeof expected === 'boolean'
        : typeof expected === 'string';
    // An undeclared value type or out-of-enum string is unknown, not a
    // measured mismatch.
    if (!declaredValue || !expectedValue) return 'unknown';
    if (
      typeof selected === 'string' &&
      declared.values !== null &&
      (!declared.values.includes(selected) ||
        typeof expected !== 'string' ||
        !declared.values.includes(expected))
    )
      return 'unknown';
    if (selected !== expected) result = false;
  }
  return result;
}

function resolveOptions(
  finding: PublicResearchFinding,
  appId: string | null,
  metadata: InsightsMetadata,
  selection: InsightsSelection,
): OptionResolution {
  const reference = finding.coverage.patch;
  if (reference === null) return { patch: null, optionMatch: null };
  const patch = resolvePatch(reference, finding.packageName, appId, metadata);
  return {
    patch,
    optionMatch: matchesOptionPredicate(
      reference.optionPredicate,
      patch,
      selection,
    ),
  };
}

function findingView(
  finding: PublicResearchFinding,
  app: App | null,
  metadata: InsightsMetadata,
  selection: InsightsSelection,
): InsightsFindingView {
  const options = resolveOptions(finding, app?.id ?? null, metadata, selection);
  return {
    id: finding.id,
    packageName: finding.packageName,
    appId: app?.id ?? null,
    appName: app?.name ?? finding.packageName,
    version: finding.version,
    versionCode: finding.versionCode,
    variant: finding.variant,
    implementation: finding.implementation,
    presence: finding.presence,
    evidence: finding.evidence,
    coverage: {
      patch: finding.coverage.patch,
      patchResolved: options.patch !== null,
      optionMatch: options.optionMatch,
      status: finding.coverage.status,
      targetedCategories: finding.coverage.targetedCategories,
      verification: finding.coverage.verification,
    },
    review: {
      status: 'authenticated-independent',
      reviewerId: finding.review.reviewerId!,
      decidedAt: finding.review.decidedAt!,
      attestationSha256: finding.review.attestationSha256!,
      reviewedDatasetCommit: finding.review.reviewedDatasetCommit!,
    },
    redaction: {
      status: 'complete',
      manifestSha256: finding.redaction.manifestSha256!,
    },
  };
}

function semanticKey(finding: PublicResearchFinding): string {
  return canonicalJson({
    packageName: finding.packageName,
    version: finding.version,
    versionCode: finding.versionCode,
    variant: finding.variant,
    implementation: finding.implementation,
    presence: finding.presence,
    evidence: finding.evidence,
    coverage: finding.coverage,
  });
}

function deduplicateAccepted(
  findings: readonly PublicResearchFinding[],
): readonly PublicResearchFinding[] {
  const byKey = new Map<string, PublicResearchFinding>();
  for (const finding of findings) {
    const key = semanticKey(finding);
    const prior = byKey.get(key);
    if (prior === undefined || compareUtf8(finding.id, prior.id) < 0)
      byKey.set(key, finding);
  }
  return [...byKey.values()].sort((a, b) => compareUtf8(a.id, b.id));
}

function computeDenominators(
  findings: readonly InsightsFindingView[],
): ObservationDenominators | null {
  if (findings.length === 0) return null;
  const presence = emptyPresenceCounts();
  const coverage = emptyCoverageCounts();
  const implementations = new Set<string>();
  const providers = new Set<string>();
  const apps = new Set<string>();
  let knownImplementationObservations = 0;
  let unknownProviderObservations = 0;
  const optionMatches: { matched: number; unmatched: number; unknown: number } =
    { matched: 0, unmatched: 0, unknown: 0 };
  let hasOptionMatches = false;

  for (const finding of findings) {
    apps.add(finding.packageName);
    presence[finding.presence] += 1;
    incrementCoverage(coverage, finding.coverage.status);
    if (finding.implementation !== null) {
      knownImplementationObservations += 1;
      implementations.add(finding.implementation.id);
      if (finding.implementation.provider === null)
        unknownProviderObservations += 1;
      else providers.add(finding.implementation.provider);
    }
    if (finding.coverage.optionMatch !== null) {
      hasOptionMatches = true;
      if (finding.coverage.optionMatch === true) optionMatches.matched += 1;
      else if (finding.coverage.optionMatch === false)
        optionMatches.unmatched += 1;
      else optionMatches.unknown += 1;
    }
  }

  return {
    acceptedFindings: findings.length,
    knownImplementationObservations,
    unknownImplementationObservations:
      findings.length - knownImplementationObservations,
    unknownProviderObservations,
    distinctImplementations: implementations.size,
    distinctProviders: providers.size,
    distinctApps: apps.size,
    presence,
    coverage,
    optionMatches: hasOptionMatches ? optionMatches : null,
  };
}

function researchState(
  accepted: number,
  withheld: number,
): InsightsResearchState {
  if (accepted > 0 && withheld > 0) return 'partial';
  if (accepted > 0) return 'observed';
  if (withheld > 0) return 'withheld';
  return 'missing';
}

interface ArtifactBucket {
  readonly packageName: string;
  readonly variant: string | null;
  readonly versionCode: number | null;
  readonly accepted: PublicResearchFinding[];
  withheld: number;
  declared: boolean;
}

interface VariantBucket {
  readonly variant: string | null;
  readonly artifacts: Map<string, ArtifactBucket>;
}

interface VersionBucket {
  readonly version: string;
  readonly variants: Map<string, VariantBucket>;
}

interface WithheldEntry {
  readonly packageName: string;
  readonly version: string;
  readonly variant: string | null;
  readonly versionCode: number | null;
  readonly reason: WithheldReason;
}

function artifactKey(versionCode: number | null): string {
  return versionCode === null ? 'null' : String(versionCode);
}

function variantKey(variant: string | null): string {
  return variant === null ? '\u0000base' : variant;
}

interface BuildContext {
  readonly metadata: InsightsMetadata;
  readonly selection: InsightsSelection;
  readonly appsByPackage: ReadonlyMap<string, App>;
}

function buildArtifact(
  bucket: ArtifactBucket,
  declaredVersionCode: number | null,
  context: BuildContext,
): InsightsArtifactView {
  const app = context.appsByPackage.get(bucket.packageName) ?? null;
  const findings = bucket.accepted.map((finding) =>
    findingView(finding, app, context.metadata, context.selection),
  );
  const versionCodeMatch =
    findings.length === 0 ||
    declaredVersionCode === null ||
    bucket.versionCode === null
      ? null
      : declaredVersionCode === bucket.versionCode;
  return {
    variant: bucket.variant,
    versionCode: bucket.versionCode,
    declaredVersionCode,
    versionCodeMatch,
    declared: bucket.declared,
    findings,
    denominators: computeDenominators(findings),
    withheld: bucket.withheld,
    researchState: researchState(findings.length, bucket.withheld),
  };
}

/**
 * Pure transformation from a sanitized export plus existing root metadata into
 * typed public views. Existing app/patch metadata is injected instead of being
 * re-parsed here. Missing targets keep null denominators.
 */
export function buildInsightsView(
  input: unknown,
  metadata: InsightsMetadata,
  options: {
    readonly expectation?: PublicResearchExpectation;
    readonly selection?: InsightsSelection;
  } = {},
): InsightsView {
  const validation = validatePublicResearchExport(input, options.expectation);
  if (!validation.ok) {
    return {
      status: 'unavailable',
      code: validation.code,
      reason: validation.message,
      problems: validation.problems,
    };
  }
  const data = validation.data;
  const selection = options.selection ?? {};
  const appsByPackage = new Map<string, App>();
  for (const app of metadata.apps) {
    if (!appsByPackage.has(app.packageName))
      appsByPackage.set(app.packageName, app);
  }

  const versionBuckets = new Map<string, VersionBucket>();
  const withheldByReason: Partial<Record<WithheldReason, number>> = {};
  const withheldEntries: WithheldEntry[] = [];

  const acceptedCandidates: PublicResearchFinding[] = [];
  for (const finding of data.findings) {
    const reason = withheldReason(finding, data);
    if (reason === null) {
      acceptedCandidates.push(finding);
      continue;
    }
    withheldByReason[reason] = (withheldByReason[reason] ?? 0) + 1;
    withheldEntries.push({
      packageName: finding.packageName,
      version: finding.version,
      variant: finding.variant,
      versionCode: finding.versionCode,
      reason,
    });
  }
  const accepted = deduplicateAccepted(acceptedCandidates);

  const bucketFor = (
    packageName: string,
    version: string,
    variant: string | null,
    versionCode: number | null,
  ): ArtifactBucket => {
    const versionId = insightsVersionKey(packageName, version);
    let versionBucket = versionBuckets.get(versionId);
    if (versionBucket === undefined) {
      versionBucket = { version, variants: new Map() };
      versionBuckets.set(versionId, versionBucket);
    }
    const vKey = variantKey(variant);
    let variantBucket = versionBucket.variants.get(vKey);
    if (variantBucket === undefined) {
      variantBucket = { variant, artifacts: new Map() };
      versionBucket.variants.set(vKey, variantBucket);
    }
    const aKey = artifactKey(versionCode);
    let artifact = variantBucket.artifacts.get(aKey);
    if (artifact === undefined) {
      artifact = {
        packageName,
        variant,
        versionCode,
        accepted: [],
        withheld: 0,
        declared: false,
      };
      variantBucket.artifacts.set(aKey, artifact);
    }
    return artifact;
  };

  for (const finding of accepted) {
    const bucket = bucketFor(
      finding.packageName,
      finding.version,
      finding.variant,
      finding.versionCode,
    );
    bucket.accepted.push(finding);
  }
  for (const entry of withheldEntries) {
    bucketFor(
      entry.packageName,
      entry.version,
      entry.variant,
      entry.versionCode,
    ).withheld += 1;
  }

  const context: BuildContext = { metadata, selection, appsByPackage };
  {
    const packages = new Set<string>();
    for (const app of metadata.apps) packages.add(app.packageName);
    for (const finding of data.findings) packages.add(finding.packageName);
    for (const entry of withheldEntries) packages.add(entry.packageName);

    const sortedPackages = [...packages].sort(compareUtf8);
    const appViews: InsightsAppView[] = [];
    for (const packageName of sortedPackages) {
      const app = appsByPackage.get(packageName) ?? null;
      const supportedVersions = app?.supportedVersions ?? [];
      const supportedSet = new Set(supportedVersions);
      const researchVersions = [...versionBuckets.entries()]
        .filter(([key]) => key.startsWith(`${packageName}\u0000`))
        .map(([, bucket]) => bucket.version);
      const versions: string[] = [];
      for (const version of supportedVersions)
        if (!versions.includes(version)) versions.push(version);
      const historical = researchVersions
        .filter((version) => !supportedSet.has(version))
        .sort((a, b) => compareVersionNames(b, a));
      versions.push(...historical);

      if (versions.length === 0) continue;

      const versionViews: InsightsVersionView[] = versions.map((version) =>
        buildVersionView(
          packageName,
          app,
          version,
          versionBuckets.get(insightsVersionKey(packageName, version)) ?? null,
          context,
        ),
      );

      const selectedVersion =
        (selection.versions?.[packageName] !== undefined &&
        versionViews.some(
          (entry) => entry.version === selection.versions![packageName],
        )
          ? selection.versions![packageName]!
          : undefined) ??
        (app?.latestSupportedVersion !== undefined &&
        versionViews.some(
          (entry) => entry.version === app.latestSupportedVersion,
        )
          ? app.latestSupportedVersion
          : undefined) ??
        versionViews.find((entry) => entry.support === 'supported')?.version ??
        versionViews[0]!.version;
      const selected = versionViews.find(
        (entry) => entry.version === selectedVersion,
      )!;

      appViews.push({
        appId: app?.id ?? null,
        appName: app?.name ?? packageName,
        packageName,
        appIconColor: app?.appIconColor ?? null,
        supported: app !== null,
        versions: versionViews,
        selectedVersion,
        selectedVariant: selected.selectedVariant,
        selectedVersionCode: selected.selectedVersionCode,
        findings: selected.findings,
        denominators: selected.denominators,
        withheld: versionViews.reduce(
          (total, entry) => total + entry.withheld,
          0,
        ),
        researchState: selected.researchState,
      });
    }

    const allAcceptedFindings = appViews.flatMap((app) =>
      app.versions.flatMap((version) => {
        // Count every artifact once, independent of selection.
        return version.variants.flatMap((variant) =>
          variant.artifacts.flatMap((artifact) => artifact.findings),
        );
      }),
    );
    const uniqueAccepted = new Map<string, InsightsFindingView>();
    for (const finding of allAcceptedFindings)
      uniqueAccepted.set(finding.id, finding);
    const denominators = computeDenominators([...uniqueAccepted.values()]);
    const withheldTotal = withheldEntries.length;

    return {
      status: 'available',
      isEmpty: [...uniqueAccepted.values()].length === 0 && withheldTotal === 0,
      metadata: {
        schemaVersion: INSIGHTS_PUBLIC_SCHEMA_VERSION,
        dataset: data.dataset,
        bundle: data.bundle,
        methodology: data.methodology,
        redaction: data.redaction,
      },
      apps: appViews,
      implementations: summarizeImplementations([...uniqueAccepted.values()]),
      denominators,
      withheld: {
        total: withheldTotal,
        byReason: withheldByReason,
      },
    };
  }
}

function buildVersionView(
  packageName: string,
  app: App | null,
  version: string,
  bucket: VersionBucket | null,
  context: BuildContext,
): InsightsVersionView {
  const { selection } = context;
  const target =
    app?.targets.find((entry) => entry.version === version) ?? null;
  const declaredVersionCodes =
    target?.versionCodes === null || target?.versionCodes === undefined
      ? null
      : target.versionCodes;
  const versionKey = insightsVersionKey(packageName, version);
  const variants = new Map<string, VariantBucket>();
  if (bucket !== null)
    for (const [key, variant] of bucket.variants) variants.set(key, variant);

  // Declared variant codes are targets even when no finding exists yet.
  if (
    declaredVersionCodes !== null &&
    Object.keys(declaredVersionCodes).length > 0
  ) {
    for (const variantName of Object.keys(declaredVersionCodes).sort(
      compareUtf8,
    )) {
      const key = variantKey(variantName);
      let variant = variants.get(key);
      if (variant === undefined) {
        variant = { variant: variantName, artifacts: new Map() };
        variants.set(key, variant);
      }
      const code = declaredVersionCodes[variantName]!;
      const aKey = artifactKey(code);
      if (!variant.artifacts.has(aKey))
        variant.artifacts.set(aKey, {
          packageName,
          variant: variantName,
          versionCode: code,
          accepted: [],
          withheld: 0,
          declared: true,
        });
      else variant.artifacts.get(aKey)!.declared = true;
    }
  } else if (!variants.has(variantKey(null))) {
    variants.set(variantKey(null), {
      variant: null,
      artifacts: new Map([
        [
          artifactKey(null),
          {
            packageName,
            variant: null,
            versionCode: null,
            accepted: [],
            withheld: 0,
            declared: true,
          },
        ],
      ]),
    });
  }

  const variantRank = (variant: string | null): number => {
    if (variant === null) return 0;
    if (/^(base|universal)$/i.test(variant)) return 1;
    return 2;
  };
  const sortedVariants = [...variants.values()].sort((a, b) => {
    const ranked = variantRank(a.variant) - variantRank(b.variant);
    return ranked !== 0 ? ranked : compareNullable(a.variant, b.variant);
  });
  const selectedVariantName = selection.variants?.[versionKey];
  const selectedVariantBucket =
    (selectedVariantName !== undefined
      ? sortedVariants.find(
          (variant) => variant.variant === selectedVariantName,
        )
      : undefined) ??
    sortedVariants.find((variant) =>
      [...variant.artifacts.values()].some(
        (artifact) => artifact.accepted.length > 0,
      ),
    ) ??
    sortedVariants[0];

  const variantViews: InsightsVariantView[] = sortedVariants.map((variant) => {
    const declared =
      variant.variant === null
        ? null
        : (declaredVersionCodes?.[variant.variant] ?? null);
    const explicitCode =
      variant === selectedVariantBucket
        ? selection.versionCodes?.[versionKey]
        : undefined;
    const artifacts = [...variant.artifacts.values()]
      .sort((a, b) => compareNullable(a.versionCode, b.versionCode))
      .map((artifact) => buildArtifact(artifact, declared, context));
    const selectedArtifact =
      artifacts.find((artifact) => artifact.versionCode === explicitCode) ??
      artifacts.find((artifact) => artifact.versionCode === declared) ??
      artifacts.find((artifact) => artifact.versionCode === null) ??
      artifacts[0]!;
    return {
      variant: variant.variant,
      artifacts,
      selectedVersionCode: selectedArtifact.versionCode,
      findings: selectedArtifact.findings,
      denominators: selectedArtifact.denominators,
      withheld: artifacts.reduce(
        (total, artifact) => total + artifact.withheld,
        0,
      ),
      researchState: selectedArtifact.researchState,
    };
  });

  const selectedVariant =
    variantViews.find(
      (variant) => variant.variant === selectedVariantBucket?.variant,
    ) ?? variantViews[0]!;
  return {
    version,
    support:
      app === null
        ? 'unknown'
        : app.supportedVersions.includes(version)
          ? 'supported'
          : 'historical',
    declaredVersionCodes,
    variants: variantViews,
    selectedVariant: selectedVariant.variant,
    selectedVersionCode: selectedVariant.selectedVersionCode,
    findings: selectedVariant.findings,
    denominators: selectedVariant.denominators,
    withheld: variantViews.reduce(
      (total, variant) => total + variant.withheld,
      0,
    ),
    researchState: selectedVariant.researchState,
  };
}

function summarizeImplementations(
  findings: readonly InsightsFindingView[],
): readonly ImplementationSummary[] {
  const summaries = new Map<
    string,
    {
      implementation: PublicImplementation;
      observationCount: number;
      apps: Set<string>;
      versions: Set<string>;
      presence: MutablePresenceCounts;
      coverage: MutableCoverageCounts;
    }
  >();

  for (const finding of findings) {
    if (finding.implementation === null) continue;
    const id = finding.implementation.id;
    let summary = summaries.get(id);
    if (summary === undefined) {
      summary = {
        implementation: finding.implementation,
        observationCount: 0,
        apps: new Set(),
        versions: new Set(),
        presence: emptyPresenceCounts(),
        coverage: emptyCoverageCounts(),
      };
      summaries.set(id, summary);
    }
    summary.observationCount += 1;
    summary.apps.add(finding.packageName);
    summary.versions.add(`${finding.packageName}\u0000${finding.version}`);
    summary.presence[finding.presence] += 1;
    incrementCoverage(summary.coverage, finding.coverage.status);
  }

  return [...summaries.values()]
    .map((summary) => ({
      id: summary.implementation.id,
      name: summary.implementation.name,
      provider: summary.implementation.provider,
      category: summary.implementation.category,
      party: summary.implementation.party,
      observationCount: summary.observationCount,
      distinctAppCount: summary.apps.size,
      distinctVersionCount: summary.versions.size,
      packageNames: [...summary.apps].sort(compareUtf8),
      presence: summary.presence,
      coverage: summary.coverage,
    }))
    .sort((a, b) => compareUtf8(a.id, b.id));
}

interface DownloadFinding {
  readonly findingId: string;
  readonly packageName: string;
  readonly appId: string | null;
  readonly appName: string;
  readonly version: string;
  readonly versionCode: number | null;
  readonly variant: string | null;
  readonly implementation: PublicImplementation | null;
  readonly presence: Presence;
  readonly evidenceScope: EvidenceScope;
  readonly evidenceCitations: readonly PublicEvidenceCitation[];
  readonly patch: PublicPatchReference | null;
  readonly coverageStatus: CoverageLevel;
  readonly targetedCategories: readonly Category[];
  readonly verification: Verification;
  readonly optionMatch: boolean | 'unknown' | null;
  readonly reviewStatus: 'authenticated-independent';
  readonly reviewerId: string;
  readonly reviewedDatasetCommit: string;
  readonly reviewDecidedAt: string;
  readonly reviewAttestationSha256: string;
  readonly redactionStatus: 'complete';
  readonly redactionManifestSha256: string;
}

function downloadFindings(
  view: InsightsAvailableView,
): readonly DownloadFinding[] {
  const findings = view.apps.flatMap((app) =>
    app.versions.flatMap((version) =>
      version.variants.flatMap((variant) =>
        variant.artifacts.flatMap((artifact) =>
          artifact.findings.map((finding) => ({
            findingId: finding.id,
            packageName: finding.packageName,
            appId: finding.appId,
            appName: finding.appName,
            version: finding.version,
            versionCode: finding.versionCode,
            variant: finding.variant,
            implementation: finding.implementation,
            presence: finding.presence,
            evidenceScope: finding.evidence.scope,
            evidenceCitations: finding.evidence.citations,
            patch: finding.coverage.patch,
            coverageStatus: finding.coverage.status,
            targetedCategories: finding.coverage.targetedCategories,
            verification: finding.coverage.verification,
            optionMatch: finding.coverage.optionMatch,
            reviewStatus: finding.review.status,
            reviewerId: finding.review.reviewerId,
            reviewedDatasetCommit: finding.review.reviewedDatasetCommit,
            reviewDecidedAt: finding.review.decidedAt,
            reviewAttestationSha256: finding.review.attestationSha256,
            redactionStatus: finding.redaction.status,
            redactionManifestSha256: finding.redaction.manifestSha256,
          })),
        ),
      ),
    ),
  );
  const unique = new Map<string, DownloadFinding>();
  for (const finding of findings)
    if (!unique.has(finding.findingId)) unique.set(finding.findingId, finding);
  return [...unique.values()].sort((a, b) => {
    return (
      compareUtf8(a.packageName, b.packageName) ||
      compareVersionNames(b.version, a.version) ||
      compareNullable(a.variant, b.variant) ||
      compareNullable(a.versionCode, b.versionCode) ||
      compareUtf8(
        a.implementation?.id ?? '\uffff',
        b.implementation?.id ?? '\uffff',
      ) ||
      compareUtf8(
        a.patch?.patchId ?? a.patch?.name ?? '',
        b.patch?.patchId ?? b.patch?.name ?? '',
      ) ||
      compareUtf8(a.findingId, b.findingId)
    );
  });
}

function downloadPayload(
  view: InsightsAvailableView,
  findings: readonly DownloadFinding[],
): unknown {
  return {
    schemaVersion: INSIGHTS_PUBLIC_SCHEMA_VERSION,
    kind: 'insights-public-research-download',
    dataset: view.metadata.dataset,
    bundle: view.metadata.bundle,
    methodology: view.metadata.methodology,
    redaction: view.metadata.redaction,
    scope: {
      source: 'accepted-public-findings',
      appsRepresented:
        view.denominators === null ? 0 : view.denominators.distinctApps,
      findings: findings.length,
      supportedTargets: view.apps.reduce(
        (total, app) =>
          total +
          app.versions.filter((version) => version.support === 'supported')
            .length,
        0,
      ),
      historicalTargets: view.apps.reduce(
        (total, app) =>
          total +
          app.versions.filter((version) => version.support === 'historical')
            .length,
        0,
      ),
      supportedTargetsWithoutAcceptedResearch: view.apps.reduce(
        (total, app) =>
          total +
          app.versions.filter(
            (version) =>
              version.support === 'supported' &&
              !version.variants.some((variant) =>
                variant.artifacts.some(
                  (artifact) => artifact.findings.length > 0,
                ),
              ),
          ).length,
        0,
      ),
      missingResearch: view.denominators === null,
      denominators: view.denominators,
      withheld: view.withheld,
      limitations:
        'Counts describe accepted research observations, not app traffic. Option matching represents declared patch options only. A missing target is unknown research coverage, not absence.',
    },
    findings: findings.map((finding) => ({
      findingId: finding.findingId,
      packageName: finding.packageName,
      appId: finding.appId,
      appName: finding.appName,
      version: finding.version,
      versionCode: finding.versionCode,
      variant: finding.variant,
      implementation: finding.implementation,
      presence: finding.presence,
      evidence: {
        scope: finding.evidenceScope,
        citations: finding.evidenceCitations,
      },
      coverage: {
        patch: finding.patch,
        status: finding.coverageStatus,
        targetedCategories: finding.targetedCategories,
        verification: finding.verification,
        optionMatch: finding.optionMatch,
      },
      review: {
        status: finding.reviewStatus,
        reviewerId: finding.reviewerId,
        reviewedDatasetCommit: finding.reviewedDatasetCommit,
        decidedAt: finding.reviewDecidedAt,
        attestationSha256: finding.reviewAttestationSha256,
      },
      redaction: {
        status: finding.redactionStatus,
        manifestSha256: finding.redactionManifestSha256,
      },
    })),
  };
}

/**
 * Deterministic public JSON download. Returns null while the export is
 * unavailable; it never renders fixture or unaccepted findings.
 */
export function buildInsightsJson(view: InsightsView): string | null {
  if (view.status !== 'available') return null;
  return `${JSON.stringify(
    canonicalize(downloadPayload(view, downloadFindings(view))),
    null,
    2,
  )}\n`;
}

function csvCell(value: string): string {
  const dangerous = hasLeadingFormula(value);
  const neutralized = dangerous ? `'${value}` : value;
  return `"${neutralized.replaceAll('"', '""')}"`;
}

function csvRow(values: readonly string[]): string {
  return values.map(csvCell).join(',');
}

const CSV_HEADER = [
  'schemaVersion',
  'datasetRevision',
  'datasetDigest',
  'observationsSha256',
  'coverageSha256',
  'registrySha256',
  'manifestSha256',
  'bundleVersion',
  'bundleDigest',
  'bundleChannel',
  'methodologyUrl',
  'methodologyVersion',
  'findingId',
  'packageName',
  'appId',
  'appName',
  'version',
  'versionCode',
  'variant',
  'implementationId',
  'implementationName',
  'implementationProvider',
  'implementationCategory',
  'implementationParty',
  'presence',
  'evidenceScope',
  'evidenceCitationsJson',
  'patchId',
  'patchName',
  'optionPredicateJson',
  'coverageStatus',
  'targetedCategoriesJson',
  'verification',
  'optionMatch',
  'reviewStatus',
  'reviewerId',
  'reviewedDatasetCommit',
  'reviewDecidedAt',
  'reviewAttestationSha256',
  'redactionStatus',
  'redactionManifestSha256',
] as const;

/**
 * Deterministic public CSV download with spreadsheet-formula neutralization.
 * Citation URLs were already validated as safe public URLs by the contract.
 */
export function buildInsightsCsv(view: InsightsView): string | null {
  if (view.status !== 'available') return null;
  const data = view.metadata;
  const rows = downloadFindings(view).map((finding) =>
    csvRow([
      String(INSIGHTS_PUBLIC_SCHEMA_VERSION),
      data.dataset.revision.commit,
      data.dataset.revision.digest,
      data.dataset.digests.observations,
      data.dataset.digests.coverage,
      data.dataset.digests.registry,
      data.dataset.digests.manifest,
      data.bundle.version,
      data.bundle.digest,
      data.bundle.channel,
      data.methodology.url,
      data.methodology.version,
      finding.findingId,
      finding.packageName,
      finding.appId ?? '',
      finding.appName,
      finding.version,
      finding.versionCode === null ? '' : String(finding.versionCode),
      finding.variant ?? '',
      finding.implementation?.id ?? '',
      finding.implementation?.name ?? '',
      finding.implementation?.provider ?? '',
      finding.implementation?.category ?? '',
      finding.implementation?.party ?? '',
      finding.presence,
      finding.evidenceScope,
      canonicalJson(finding.evidenceCitations),
      finding.patch?.patchId ?? '',
      finding.patch?.name ?? '',
      finding.patch === null
        ? ''
        : canonicalJson(finding.patch.optionPredicate),
      finding.coverageStatus,
      canonicalJson(finding.targetedCategories),
      finding.verification,
      finding.optionMatch === null ? '' : String(finding.optionMatch),
      finding.reviewStatus,
      finding.reviewerId,
      finding.reviewedDatasetCommit,
      finding.reviewDecidedAt,
      finding.reviewAttestationSha256,
      finding.redactionStatus,
      finding.redactionManifestSha256,
    ]),
  );
  return `${[csvRow(CSV_HEADER), ...rows].join('\n')}\n`;
}

export function buildInsightsDownloads(
  view: InsightsView,
): InsightsDownloads | null {
  const json = buildInsightsJson(view);
  const csv = buildInsightsCsv(view);
  return json === null || csv === null ? null : { json, csv };
}
