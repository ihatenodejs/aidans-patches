import type { Patch } from './types';
import type {
  Category,
  CoverageLevel,
  EvidenceKind,
  EvidenceScope,
  InsightsFindingView,
  InsightsResearchState,
  InsightsTargetSupport,
  Party,
  Presence,
  PublicPatchReference,
  Verification,
} from './insights';
import {
  matchesOptionPredicate,
  type OptionValue,
  type PredicateOption,
  type PredicatePatch,
} from './option-predicate';

/**
 * Presentation model for App X-Ray. Everything here derives from the plan 13
 * typed views and the existing app/patch catalog; it parses no research records
 * and makes no privacy or traffic claims.
 */

export const CATEGORY_ORDER: readonly Category[] = [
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

const CATEGORY_NAMES: Record<Category, string> = {
  analytics: 'Analytics',
  diagnostics: 'Diagnostics',
  advertising: 'Advertising',
  attribution: 'Attribution',
  identifiers: 'Identifiers',
  marketing: 'Marketing',
  consent: 'Consent',
  integrity: 'Integrity',
  other: 'Other',
};

/** Category hue only. Ring segments are equal-sized; the ring is not a score. */
export const CATEGORY_COLORS: Record<Category | 'unknown', string> = {
  analytics: '#60a5fa',
  diagnostics: '#34d399',
  advertising: '#fbbf24',
  attribution: '#f472b6',
  identifiers: '#a78bfa',
  marketing: '#fb923c',
  consent: '#22d3ee',
  integrity: '#f87171',
  other: '#a1a1aa',
  unknown: '#71717a',
};

export const FINGERPRINT_RADIUS = 34;
export const FINGERPRINT_CIRCUMFERENCE = 2 * Math.PI * FINGERPRINT_RADIUS;

export interface CategorySlice {
  readonly key: Category | 'unknown';
  readonly label: string;
  readonly count: number;
  readonly color: string;
}

export interface FingerprintSegment extends CategorySlice {
  readonly dash: string;
  readonly offset: number;
}

export function categoryLabel(category: Category): string {
  return CATEGORY_NAMES[category];
}

/**
 * Categories present among accepted observations, in the canonical order, with
 * unresolved implementations collected under a distinct unknown slice.
 */
export function countCategories(
  findings: readonly InsightsFindingView[],
): readonly CategorySlice[] {
  const counts = new Map<Category | 'unknown', number>();
  for (const finding of findings) {
    const key = finding.implementation?.category ?? 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const slices: CategorySlice[] = [];
  for (const category of CATEGORY_ORDER) {
    const count = counts.get(category);
    if (count !== undefined) {
      slices.push({
        key: category,
        label: CATEGORY_NAMES[category],
        count,
        color: CATEGORY_COLORS[category],
      });
    }
  }
  const unknown = counts.get('unknown');
  if (unknown !== undefined) {
    slices.push({
      key: 'unknown',
      label: 'Unknown implementation',
      count: unknown,
      color: CATEGORY_COLORS.unknown,
    });
  }
  return slices;
}

/**
 * Equal-arc segments: one per category represented, never proportional to a
 * privacy risk. Counts live in the adjacent text legend and table.
 */
export function fingerprintSegments(
  slices: readonly CategorySlice[],
): readonly FingerprintSegment[] {
  if (slices.length === 0) return [];
  const length = FINGERPRINT_CIRCUMFERENCE / slices.length;
  return slices.map((slice, index) => {
    const visible = slices.length === 1 ? length : Math.max(length - 1.5, 1);
    return {
      ...slice,
      dash: `${visible} ${FINGERPRINT_CIRCUMFERENCE - visible}`,
      offset: index === 0 ? 0 : -index * length,
    };
  });
}

export function targetSupportLabel(support: InsightsTargetSupport): string {
  switch (support) {
    case 'supported':
      return 'Supported target';
    case 'historical':
      return 'Historical target';
    case 'unknown':
      return 'Uncatalogued target';
  }
}

export function targetSupportDescription(
  support: InsightsTargetSupport,
): string {
  switch (support) {
    case 'supported':
      return 'This version is in the current patch compatibility catalog.';
    case 'historical':
      return 'This version is no longer a supported patch target. Observations are kept for history and do not describe current patch support.';
    case 'unknown':
      return 'This version is not in the current app catalog, so target support is unknown.';
  }
}

export function researchStateLabel(state: InsightsResearchState): string {
  switch (state) {
    case 'observed':
      return 'Observations available';
    case 'partial':
      return 'Partial observations';
    case 'withheld':
      return 'Research withheld';
    case 'missing':
      return 'No accepted observations';
  }
}

export function researchStateDescription(state: InsightsResearchState): string {
  switch (state) {
    case 'observed':
      return 'Accepted observations are shown for this exact selection.';
    case 'partial':
      return 'Some observations are withheld by review or redaction gates; only accepted observations are counted.';
    case 'withheld':
      return 'Every observation for this selection is withheld by review or redaction gates. Nothing is shown or counted.';
    case 'missing':
      return 'No accepted observations exist for this selection. This is not evidence of absence or of privacy.';
  }
}

export function presenceLabel(presence: Presence): string {
  switch (presence) {
    case 'documented':
      return 'Documented';
    case 'static-detected':
      return 'Statically detected';
    case 'runtime-observed':
      return 'Runtime observed';
    case 'not-detected-in-scope':
      return 'Not detected in scope';
    case 'unknown':
      return 'Unknown';
  }
}

export function presenceDescription(presence: Presence): string {
  switch (presence) {
    case 'documented':
      return 'Presence is documented by a public source.';
    case 'static-detected':
      return 'Presence was observed in a static scan of this build.';
    case 'runtime-observed':
      return 'Presence was observed while this build ran.';
    case 'not-detected-in-scope':
      return 'Not detected within the reviewed scope. This does not establish absence outside that scope.';
    case 'unknown':
      return 'Presence is unknown for this observation.';
  }
}

export function coverageLabel(coverage: CoverageLevel): string {
  switch (coverage) {
    case 'targeted':
      return 'Targeted';
    case 'partial':
      return 'Partial';
    case 'not-addressed':
      return 'Not addressed';
    case 'unknown':
      return 'Unknown';
  }
}

export function coverageDescription(coverage: CoverageLevel): string {
  switch (coverage) {
    case 'targeted':
      return 'A declared patch targets this implementation category.';
    case 'partial':
      return 'Declared patch coverage is partial for this observation.';
    case 'not-addressed':
      return 'No declared patch addresses this observation.';
    case 'unknown':
      return 'Patch coverage is unknown for this observation.';
  }
}

export function verificationLabel(verification: Verification): string {
  switch (verification) {
    case 'documented':
      return 'Documented';
    case 'application-tested':
      return 'Application tested';
    case 'scoped-behavior-tested':
      return 'Scoped behavior tested';
    case 'unknown':
      return 'Unknown';
  }
}

export function partyLabel(party: Party): string {
  switch (party) {
    case 'first-party':
      return 'First-party';
    case 'third-party':
      return 'Third-party';
    case 'unknown':
      return 'Party unknown';
  }
}

export function evidenceScopeLabel(scope: EvidenceScope): string {
  switch (scope) {
    case 'documented':
      return 'Documented source';
    case 'static':
      return 'Static artifact';
    case 'runtime':
      return 'Runtime observation';
    case 'unknown':
      return 'Scope unknown';
  }
}

export function evidenceKindLabel(kind: EvidenceKind): string {
  switch (kind) {
    case 'documented-source':
      return 'Documented source';
    case 'git-history':
      return 'Git history';
    case 'artifact-static':
      return 'Static artifact';
    case 'artifact-dynamic':
      return 'Runtime artifact';
    case 'device-observation':
      return 'Device observation';
    case 'patch-verification':
      return 'Patch verification';
    case 'review-decision':
      return 'Review decision';
  }
}

export function formatOptionValue(value: OptionValue): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

export function predicateText(
  predicate: Readonly<Record<string, OptionValue>> | null,
): string | null {
  if (predicate === null) return null;
  const keys = Object.keys(predicate).sort();
  if (keys.length === 0) return 'No values declared';
  return keys
    .map((key) => `${key} = ${formatOptionValue(predicate[key]!)}`)
    .join(' · ');
}

export function variantLabel(variant: string | null): string {
  return variant === null ? 'Variant not recorded' : `Variant ${variant}`;
}

export function versionCodeLabel(versionCode: number | null): string {
  return versionCode === null
    ? 'Version code unknown'
    : `Version code ${versionCode}`;
}

export function versionCodeMatchLabel(match: boolean | null): string {
  if (match === true) return 'matches declared target code';
  if (match === false) return 'does not match declared target code';
  return 'declared target code unknown';
}

export function declaredCodesLabel(
  codes: Readonly<Record<string, number>> | null,
): string {
  if (codes === null) return 'No declared version codes';
  const entries = Object.keys(codes)
    .sort()
    .map((variant) => `${variant} ${codes[variant]}`);
  return entries.length === 0
    ? 'No declared version codes'
    : `Declared: ${entries.join(' · ')}`;
}

export function reviewDateLabel(decidedAt: string): string {
  const date = decidedAt.slice(0, 10);
  return `Independently reviewed ${date}`;
}

export type OptionMatchState = 'match' | 'mismatch' | 'unknown' | 'none';

export function optionMatchState(
  value: boolean | 'unknown' | null,
): OptionMatchState {
  if (value === true) return 'match';
  if (value === false) return 'mismatch';
  if (value === 'unknown') return 'unknown';
  return 'none';
}

export function optionMatchLabel(state: OptionMatchState): string {
  switch (state) {
    case 'match':
      return 'Matches selected options';
    case 'mismatch':
      return 'Differs from selected options';
    case 'unknown':
      return 'Match unknown';
    case 'none':
      return 'No option predicate';
  }
}

export interface CitationLink {
  readonly url: string;
  readonly label: string;
  readonly kind: string;
}

export interface XrayFindingRow {
  readonly finding: InsightsFindingView;
  readonly implementation: string;
  readonly provider: string;
  readonly category: string;
  readonly party: string;
  readonly presence: string;
  readonly presenceDetail: string;
  readonly coverage: string;
  readonly coverageDetail: string;
  readonly verification: string;
  readonly evidenceScope: string;
  readonly patchLabel: string | null;
  readonly patchKey: string | null;
  readonly predicate: string | null;
  readonly predicateJson: string | null;
  readonly matchState: OptionMatchState;
  readonly matchLabel: string;
  readonly matchDetail: string;
  readonly review: string;
  readonly targetedCategories: string;
  readonly citations: readonly CitationLink[];
}

export interface XrayPatchRegistryEntry {
  readonly name: string;
  readonly options: readonly PredicateOption[];
}

export type XrayPatchRegistry = Record<string, XrayPatchRegistryEntry>;

export interface XrayOptionControl {
  readonly patchKey: string;
  readonly patchName: string;
  readonly optionKey: string;
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly control: 'boolean' | 'select' | 'number' | 'text';
  readonly value: OptionValue;
  readonly choices: readonly {
    readonly value: string;
    readonly label: string;
  }[];
}

export interface XrayOptionWarning {
  readonly patchName: string;
  readonly optionKey: string;
}

export interface XrayFindingsModel {
  readonly rows: readonly XrayFindingRow[];
  readonly registry: XrayPatchRegistry;
  readonly controls: readonly XrayOptionControl[];
  readonly warnings: readonly XrayOptionWarning[];
  readonly matchSummary: {
    readonly matching: number;
    readonly differing: number;
    readonly unknown: number;
  };
}

export interface XrayFindingContext {
  readonly appId: string | null;
  readonly packageName: string;
  readonly patches: readonly Patch[];
}

/**
 * Mirrors the data layer's patch join so the option simulator can find the
 * declared options behind a view reference. The view exposes the reference but
 * not the resolved patch object.
 */
export function resolveReferencedPatch(
  reference: PublicPatchReference,
  context: XrayFindingContext,
): Patch | null {
  const { patches, appId, packageName } = context;
  if (reference.patchId !== null) {
    return patches.find((patch) => patch.id === reference.patchId) ?? null;
  }
  const candidates = patches.filter((patch) => patch.name === reference.name);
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

function referenceKey(
  reference: PublicPatchReference,
  patch: Patch | null,
): string {
  if (patch !== null) return `patch:${patch.id}`;
  if (reference.patchId !== null) return `patch:${reference.patchId}`;
  return `name:${reference.name}`;
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function buildRow(
  finding: InsightsFindingView,
  context: XrayFindingContext,
): { row: XrayFindingRow; patch: Patch | null } {
  const reference = finding.coverage.patch;
  const patch =
    reference === null ? null : resolveReferencedPatch(reference, context);
  const predicate = reference?.optionPredicate ?? null;
  const patchKey = reference === null ? null : referenceKey(reference, patch);

  let matchState: OptionMatchState;
  let matchDetail: string;
  if (reference === null) {
    matchState = 'none';
    matchDetail = 'This observation has no patch reference.';
  } else if (predicate === null) {
    matchState = 'none';
    matchDetail = finding.coverage.patchResolved
      ? 'The compiled default applies; no option predicate is declared.'
      : 'No option predicate is declared, but the referenced patch could not be resolved.';
  } else {
    matchState = optionMatchState(finding.coverage.optionMatch);
    matchDetail =
      matchState === 'match'
        ? 'The declared predicate equals the selected option values.'
        : matchState === 'mismatch'
          ? 'The declared predicate differs from the selected option values.'
          : 'The patch or its declared option types could not be resolved, so the predicate cannot be evaluated.';
  }

  const targeted = finding.coverage.targetedCategories;
  return {
    row: {
      finding,
      implementation: finding.implementation?.name ?? 'Unknown implementation',
      provider: finding.implementation?.provider ?? 'Provider unknown',
      category:
        finding.implementation === null
          ? 'Unknown'
          : categoryLabel(finding.implementation.category),
      party: partyLabel(finding.implementation?.party ?? 'unknown'),
      presence: presenceLabel(finding.presence),
      presenceDetail: presenceDescription(finding.presence),
      coverage: coverageLabel(finding.coverage.status),
      coverageDetail: coverageDescription(finding.coverage.status),
      verification: verificationLabel(finding.coverage.verification),
      evidenceScope: evidenceScopeLabel(finding.evidence.scope),
      patchLabel: reference?.name ?? null,
      patchKey,
      predicate: predicateText(predicate ?? null),
      predicateJson: predicate === null ? null : JSON.stringify(predicate),
      matchState,
      matchLabel: optionMatchLabel(matchState),
      matchDetail,
      review: reviewDateLabel(finding.review.decidedAt),
      targetedCategories:
        targeted.length === 0
          ? 'None declared'
          : targeted.map(categoryLabel).join(', '),
      citations: finding.evidence.citations.map((citation) => ({
        url: citation.url,
        label: citation.label,
        kind: evidenceKindLabel(citation.kind),
      })),
    },
    patch,
  };
}

function controlType(
  option: Patch['options'][number],
): XrayOptionControl['control'] {
  if (option.type === 'boolean') return 'boolean';
  if (option.values !== null && option.values.length > 0) return 'select';
  if (typeof option.default === 'number') return 'number';
  return 'text';
}

/**
 * Rows, a serializable patch registry and the controls needed to simulate only
 * the declared predicates present in this artifact. The simulator never claims
 * traffic suppression; it evaluates equality with the selected values.
 */
export function buildXrayFindings(
  findings: readonly InsightsFindingView[],
  context: XrayFindingContext,
  idPrefix: string,
): XrayFindingsModel {
  const built = findings.map((finding) => buildRow(finding, context));
  const rows = built.map((entry) => entry.row);

  const registry: Record<string, XrayPatchRegistryEntry> = {};
  const referencedKeys = new Map<
    string,
    { readonly patch: Patch; readonly keys: Set<string> }
  >();
  for (const { row, patch } of built) {
    if (patch === null || row.patchKey === null) continue;
    if (registry[row.patchKey] === undefined) {
      registry[row.patchKey] = {
        name: patch.name,
        options: patch.options.map((option) => ({
          key: option.key,
          type: option.type,
          default: option.default,
          values: option.values,
        })),
      };
    }
    if (row.predicateJson !== null) {
      let existing = referencedKeys.get(row.patchKey);
      if (existing === undefined) {
        existing = { patch, keys: new Set() };
        referencedKeys.set(row.patchKey, existing);
      }
      const predicate = JSON.parse(row.predicateJson) as Record<
        string,
        OptionValue
      >;
      for (const key of Object.keys(predicate)) existing.keys.add(key);
    }
  }

  const controls: XrayOptionControl[] = [];
  const warnings: XrayOptionWarning[] = [];
  for (const [patchKey, entry] of [...referencedKeys.entries()].sort((a, b) =>
    a[1].patch.name.localeCompare(b[1].patch.name),
  )) {
    const predicateKeys = [...entry.keys].sort();
    for (const optionKey of predicateKeys) {
      const option = entry.patch.options.find(
        (candidate) => candidate.key === optionKey,
      );
      if (option === undefined) {
        warnings.push({ patchName: entry.patch.name, optionKey });
        continue;
      }
      controls.push({
        patchKey,
        patchName: entry.patch.name,
        optionKey,
        id: `${idPrefix}-${slug(patchKey)}-${slug(optionKey)}`,
        label: `${entry.patch.name}: ${option.title}`,
        description: option.description,
        control: controlType(option),
        value: option.default,
        choices: option.values?.map((value) => ({ value, label: value })) ?? [],
      });
    }
  }

  const summary = { matching: 0, differing: 0, unknown: 0 };
  for (const row of rows) {
    if (row.predicateJson === null) continue;
    if (row.matchState === 'match') summary.matching += 1;
    else if (row.matchState === 'mismatch') summary.differing += 1;
    else summary.unknown += 1;
  }

  return { rows, registry, controls, warnings, matchSummary: summary };
}

/** Client-side counterpart of the build-time option match. */
export function evaluateXrayOption(
  predicate: Readonly<Record<string, OptionValue>> | null,
  patch: XrayPatchRegistryEntry | null,
  selection: Readonly<Record<string, Readonly<Record<string, OptionValue>>>>,
): boolean | 'unknown' | null {
  const declared: PredicatePatch | null =
    patch === null ? null : { name: patch.name, options: patch.options };
  return matchesOptionPredicate(predicate, declared, {
    patchOptions: selection,
  });
}

export function optionSummaryLabel(summary: {
  readonly matching: number;
  readonly differing: number;
  readonly unknown: number;
}): string {
  return `${summary.matching} matching · ${summary.differing} differing · ${summary.unknown} unknown`;
}
