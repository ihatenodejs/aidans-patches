import type {
  Category,
  CoverageCounts,
  CoverageLevel,
  EvidenceScope,
  InsightsAvailableView,
  InsightsFindingView,
  Party,
  Presence,
  PresenceCounts,
  PublicEvidenceCitation,
  PublicImplementation,
} from './insights';
import {
  CATEGORY_ORDER,
  categoryLabel,
  coverageLabel,
  evidenceScopeLabel,
  partyLabel,
  presenceLabel,
} from './app-xray';

/**
 * Presentation model for the global Insights dashboard. Everything here is
 * derived from a validated plan 13 `InsightsAvailableView`; it reads no raw
 * research records, makes no traffic or privacy-score claim, and never turns a
 * missing observation into a zero-filled absence.
 */

export type DashboardScopeId = 'supported' | 'all';

export interface DashboardScopeDefinition {
  readonly id: DashboardScopeId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const DASHBOARD_SCOPES: readonly DashboardScopeDefinition[] = [
  {
    id: 'supported',
    label: 'Supported targets',
    shortLabel: 'Supported targets',
    description:
      'Accepted observations for every app version in the current compatibility catalog. Historical versions are excluded.',
  },
  {
    id: 'all',
    label: 'All researched versions',
    shortLabel: 'All versions',
    description:
      'Accepted observations for supported and historical versions together. Historical observations do not describe current patch support.',
  },
];

export const DASHBOARD_LIMITS = {
  atlasApps: 7,
  atlasImplementations: 9,
  matrixApps: 12,
  matrixImplementations: 12,
  prevalence: 20,
  providers: 8,
  providerTable: 40,
  implementations: 24,
} as const;

export const PRESENCE_ORDER: readonly Presence[] = [
  'documented',
  'static-detected',
  'runtime-observed',
  'not-detected-in-scope',
  'unknown',
];

export const COVERAGE_ORDER: readonly CoverageLevel[] = [
  'targeted',
  'partial',
  'not-addressed',
  'unknown',
];

export const EVIDENCE_SCOPE_ORDER: readonly EvidenceScope[] = [
  'documented',
  'static',
  'runtime',
  'unknown',
];

export const PARTY_ORDER: readonly Party[] = [
  'first-party',
  'third-party',
  'unknown',
];

export const PRESENCE_ABBREVIATIONS: Record<Presence, string> = {
  documented: 'D',
  'static-detected': 'S',
  'runtime-observed': 'R',
  'not-detected-in-scope': 'N',
  unknown: 'U',
};

export const MISSING_OBSERVATION_LABEL = 'No accepted observation in scope';
export const MISSING_OBSERVATION_NOTE =
  'A missing cell means no accepted observation exists for that app and implementation in this scope. It is not evidence that the implementation is absent.';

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

function addPresence(counts: MutablePresenceCounts, presence: Presence): void {
  counts[presence] += 1;
}

function addCoverage(
  counts: MutableCoverageCounts,
  coverage: CoverageLevel,
): void {
  if (coverage === 'not-addressed') counts.notAddressed += 1;
  else if (coverage === 'targeted') counts.targeted += 1;
  else if (coverage === 'partial') counts.partial += 1;
  else counts.unknown += 1;
  counts.total += 1;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumberDescending(a: number, b: number): number {
  return b - a;
}

function presenceCountsFrom(
  findings: readonly InsightsFindingView[],
): PresenceCounts {
  const counts = emptyPresenceCounts();
  for (const finding of findings) addPresence(counts, finding.presence);
  return counts;
}

function coverageCountsFrom(
  findings: readonly InsightsFindingView[],
): CoverageCounts {
  const counts = emptyCoverageCounts();
  for (const finding of findings) addCoverage(counts, finding.coverage.status);
  return counts;
}

export interface DashboardAppLink {
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
}

export interface DashboardApp extends DashboardAppLink {
  readonly hasResearch: boolean;
  readonly observationCount: number;
}

export interface DashboardPatchReference {
  readonly patchId: string | null;
  readonly name: string;
  readonly count: number;
}

export interface DashboardImplementation {
  readonly id: string;
  readonly name: string;
  readonly provider: string | null;
  readonly category: Category;
  readonly party: Party;
  readonly observationCount: number;
  readonly distinctAppCount: number;
  readonly distinctVersionCount: number;
  readonly apps: readonly DashboardAppLink[];
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
  readonly citations: readonly PublicEvidenceCitation[];
  readonly patches: readonly DashboardPatchReference[];
}

export interface DashboardProvider {
  readonly key: string;
  /** Null is the explicit unknown-ownership bucket, never a named provider. */
  readonly provider: string | null;
  readonly apps: readonly string[];
  readonly implementations: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly categories: readonly Category[];
  readonly observationCount: number;
  readonly unresolvedObservations: number;
}

export interface DashboardRelationship {
  readonly key: string;
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
  readonly implementation: PublicImplementation | null;
  readonly findings: readonly InsightsFindingView[];
  readonly observationCount: number;
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
  readonly evidenceScopes: readonly EvidenceScope[];
}

export interface DashboardFilterOption {
  readonly value: string;
  readonly label: string;
}

export interface DashboardFilterOptions {
  readonly categories: readonly DashboardFilterOption[];
  readonly parties: readonly DashboardFilterOption[];
  readonly apps: readonly DashboardFilterOption[];
  readonly versions: readonly DashboardFilterOption[];
  readonly coverage: readonly DashboardFilterOption[];
  readonly evidence: readonly DashboardFilterOption[];
}

export interface DashboardUnknownImplementation {
  readonly observationCount: number;
  readonly distinctAppCount: number;
  readonly apps: readonly DashboardAppLink[];
  readonly evidenceScopes: readonly EvidenceScope[];
  readonly citations: readonly PublicEvidenceCitation[];
}

export interface DashboardScopeModel {
  readonly id: DashboardScopeId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly findings: readonly InsightsFindingView[];
  readonly apps: readonly DashboardApp[];
  readonly implementations: readonly DashboardImplementation[];
  readonly providers: readonly DashboardProvider[];
  readonly relationships: readonly DashboardRelationship[];
  readonly filterOptions: DashboardFilterOptions;
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
  readonly researchApps: number;
  readonly catalogAppsInScope: number;
  readonly catalogAppsWithResearch: number;
  readonly catalogAppsWithoutResearch: number;
  readonly researchAppsOutsideCatalog: number;
  readonly unknownImplementation: DashboardUnknownImplementation | null;
}

function implementationKey(
  implementation: PublicImplementation | null,
): string {
  return implementation === null ? 'unknown' : `impl:${implementation.id}`;
}

function implementationCategory(
  implementation: PublicImplementation | null,
): Category | 'unknown' {
  return implementation?.category ?? 'unknown';
}

function implementationParty(
  implementation: PublicImplementation | null,
): Party {
  return implementation?.party ?? 'unknown';
}

function findingVersionKey(finding: InsightsFindingView): string {
  return `${finding.packageName}|${finding.version}`;
}

function versionInScope(
  support: InsightsAvailableView['apps'][number]['versions'][number]['support'],
  scope: DashboardScopeId,
): boolean {
  return scope === 'all' || support === 'supported';
}

function uniqueCitations(
  findings: readonly InsightsFindingView[],
): readonly PublicEvidenceCitation[] {
  const citations = new Map<string, PublicEvidenceCitation>();
  for (const finding of findings)
    for (const citation of finding.evidence.citations) {
      const key = `${citation.kind}\u0000${citation.url}\u0000${citation.label}`;
      if (!citations.has(key)) citations.set(key, citation);
    }
  return [...citations.values()].sort(
    (a, b) =>
      compareText(a.label, b.label) ||
      compareText(a.kind, b.kind) ||
      compareText(a.url, b.url),
  );
}

function patchReferences(
  findings: readonly InsightsFindingView[],
): readonly DashboardPatchReference[] {
  const patches = new Map<
    string,
    { patchId: string | null; name: string; count: number }
  >();
  for (const finding of findings) {
    const patch = finding.coverage.patch;
    if (patch === null) continue;
    const key =
      patch.patchId === null ? `name:${patch.name}` : `id:${patch.patchId}`;
    const existing = patches.get(key);
    if (existing === undefined) {
      patches.set(key, {
        patchId: patch.patchId,
        name: patch.name,
        count: 1,
      });
    } else {
      existing.count += 1;
    }
  }
  return [...patches.values()].sort(
    (a, b) =>
      compareText(a.name, b.name) ||
      compareText(a.patchId ?? '', b.patchId ?? ''),
  );
}

function evidenceScopesFrom(
  findings: readonly InsightsFindingView[],
): readonly EvidenceScope[] {
  const scopes = new Set<EvidenceScope>();
  for (const finding of findings) scopes.add(finding.evidence.scope);
  return EVIDENCE_SCOPE_ORDER.filter((scope) => scopes.has(scope));
}

function buildFilterOptions(
  findings: readonly InsightsFindingView[],
  apps: readonly DashboardAppLink[],
): DashboardFilterOptions {
  const categories = new Set<Category | 'unknown'>();
  const parties = new Set<Party>();
  const coverage = new Set<CoverageLevel>();
  const evidence = new Set<EvidenceScope>();
  const versions = new Map<string, string>();
  const researchPackages = new Set<string>();

  for (const finding of findings) {
    categories.add(implementationCategory(finding.implementation));
    parties.add(implementationParty(finding.implementation));
    coverage.add(finding.coverage.status);
    evidence.add(finding.evidence.scope);
    researchPackages.add(finding.packageName);
    versions.set(
      findingVersionKey(finding),
      `${finding.appName} ${finding.version}`,
    );
  }

  const categoryOptions: DashboardFilterOption[] = [];
  for (const category of CATEGORY_ORDER)
    if (categories.has(category))
      categoryOptions.push({
        value: category,
        label: categoryLabel(category),
      });
  if (categories.has('unknown'))
    categoryOptions.push({
      value: 'unknown',
      label: 'Unknown implementation',
    });

  return {
    categories: categoryOptions,
    parties: PARTY_ORDER.filter((party) => parties.has(party)).map((party) => ({
      value: party,
      label: partyLabel(party),
    })),
    apps: apps
      .filter((app) => researchPackages.has(app.packageName))
      .map((app) => ({ value: app.packageName, label: app.appName }))
      .sort(
        (a, b) =>
          compareText(a.label, b.label) || compareText(a.value, b.value),
      ),
    versions: [...versions.entries()]
      .map(([value, label]) => ({ value, label }))
      .sort(
        (a, b) =>
          compareText(a.label, b.label) || compareText(a.value, b.value),
      ),
    coverage: COVERAGE_ORDER.filter((level) => coverage.has(level)).map(
      (level) => ({ value: level, label: coverageLabel(level) }),
    ),
    evidence: EVIDENCE_SCOPE_ORDER.filter((scope) => evidence.has(scope)).map(
      (scope) => ({ value: scope, label: evidenceScopeLabel(scope) }),
    ),
  };
}

function buildUnknownImplementation(
  findings: readonly InsightsFindingView[],
): DashboardUnknownImplementation | null {
  const unknown = findings.filter((finding) => finding.implementation === null);
  if (unknown.length === 0) return null;
  const apps = new Map<string, DashboardAppLink>();
  for (const finding of unknown)
    if (!apps.has(finding.packageName))
      apps.set(finding.packageName, {
        appId: finding.appId,
        appName: finding.appName,
        packageName: finding.packageName,
      });
  return {
    observationCount: unknown.length,
    distinctAppCount: apps.size,
    apps: [...apps.values()].sort(
      (a, b) =>
        compareText(a.appName, b.appName) ||
        compareText(a.packageName, b.packageName),
    ),
    evidenceScopes: evidenceScopesFrom(unknown),
    citations: uniqueCitations(unknown),
  };
}

/**
 * Builds one explicit scope from the typed view. Findings are deduplicated by
 * id across artifacts before every count, so a repeated record cannot inflate
 * prevalence or provider ownership.
 */
export function buildDashboardScope(
  view: InsightsAvailableView,
  scope: DashboardScopeId,
): DashboardScopeModel {
  const definition =
    DASHBOARD_SCOPES.find((entry) => entry.id === scope) ??
    DASHBOARD_SCOPES[0]!;

  const findings = new Map<string, InsightsFindingView>();
  const apps: DashboardApp[] = [];

  for (const app of view.apps) {
    const versions = app.versions.filter((version) =>
      versionInScope(version.support, scope),
    );
    if (versions.length === 0) continue;

    const packageFindings = new Set<string>();
    for (const version of versions) {
      for (const variant of version.variants) {
        for (const artifact of variant.artifacts) {
          for (const finding of artifact.findings) {
            if (findings.has(finding.id)) continue;
            findings.set(finding.id, finding);
            packageFindings.add(finding.id);
          }
        }
      }
    }
    const appFindings = [...packageFindings]
      .map((id) => findings.get(id))
      .filter(
        (finding): finding is InsightsFindingView => finding !== undefined,
      );
    apps.push({
      appId: app.appId,
      appName: app.appName,
      packageName: app.packageName,
      hasResearch: appFindings.length > 0,
      observationCount: appFindings.length,
    });
  }

  const scopedFindings = [...findings.values()];
  const researchPackages = new Set(
    scopedFindings.map((finding) => finding.packageName),
  );
  const catalogPackages = new Set(
    apps.filter((app) => app.appId !== null).map((app) => app.packageName),
  );

  const implementationMap = new Map<
    string,
    {
      implementation: PublicImplementation;
      findings: InsightsFindingView[];
      apps: Map<string, DashboardAppLink>;
      versions: Set<string>;
    }
  >();
  const providerMap = new Map<
    string,
    {
      provider: string | null;
      apps: Set<string>;
      implementations: Map<string, string>;
      categories: Set<Category>;
      observationCount: number;
      unresolvedObservations: number;
    }
  >();
  const relationshipMap = new Map<
    string,
    {
      appId: string | null;
      appName: string;
      packageName: string;
      implementation: PublicImplementation | null;
      findings: InsightsFindingView[];
    }
  >();

  for (const finding of scopedFindings) {
    const key = implementationKey(finding.implementation);
    if (finding.implementation !== null) {
      const implementationKeyValue = `impl:${finding.implementation.id}`;
      const existing = implementationMap.get(implementationKeyValue);
      const target =
        existing ??
        (() => {
          const created = {
            implementation: finding.implementation!,
            findings: [] as InsightsFindingView[],
            apps: new Map<string, DashboardAppLink>(),
            versions: new Set<string>(),
          };
          implementationMap.set(implementationKeyValue, created);
          return created;
        })();
      target.findings.push(finding);
      if (!target.apps.has(finding.packageName))
        target.apps.set(finding.packageName, {
          appId: finding.appId,
          appName: finding.appName,
          packageName: finding.packageName,
        });
      target.versions.add(findingVersionKey(finding));
    }

    const providerKey =
      finding.implementation?.provider === null ||
      finding.implementation?.provider === undefined
        ? 'unknown'
        : `provider:${finding.implementation.provider}`;
    let provider = providerMap.get(providerKey);
    if (provider === undefined) {
      provider = {
        provider: finding.implementation?.provider ?? null,
        apps: new Set(),
        implementations: new Map(),
        categories: new Set(),
        observationCount: 0,
        unresolvedObservations: 0,
      };
      providerMap.set(providerKey, provider);
    }
    provider.apps.add(finding.packageName);
    provider.observationCount += 1;
    if (finding.implementation === null) {
      provider.unresolvedObservations += 1;
    } else {
      provider.implementations.set(
        finding.implementation.id,
        finding.implementation.name,
      );
      provider.categories.add(finding.implementation.category);
    }

    const relationshipKey = `${finding.packageName}\u0000${key}`;
    let relationship = relationshipMap.get(relationshipKey);
    if (relationship === undefined) {
      relationship = {
        appId: finding.appId,
        appName: finding.appName,
        packageName: finding.packageName,
        implementation: finding.implementation,
        findings: [],
      };
      relationshipMap.set(relationshipKey, relationship);
    }
    relationship.findings.push(finding);
  }

  const implementations: DashboardImplementation[] = [
    ...implementationMap.values(),
  ]
    .map((entry) => ({
      id: entry.implementation.id,
      name: entry.implementation.name,
      provider: entry.implementation.provider,
      category: entry.implementation.category,
      party: entry.implementation.party,
      observationCount: entry.findings.length,
      distinctAppCount: entry.apps.size,
      distinctVersionCount: entry.versions.size,
      apps: [...entry.apps.values()].sort(
        (a, b) =>
          compareText(a.appName, b.appName) ||
          compareText(a.packageName, b.packageName),
      ),
      presence: presenceCountsFrom(entry.findings),
      coverage: coverageCountsFrom(entry.findings),
      citations: uniqueCitations(entry.findings),
      patches: patchReferences(entry.findings),
    }))
    .sort(
      (a, b) =>
        compareNumberDescending(a.distinctAppCount, b.distinctAppCount) ||
        compareNumberDescending(a.observationCount, b.observationCount) ||
        compareText(a.name, b.name) ||
        compareText(a.id, b.id),
    );

  const providers: DashboardProvider[] = [...providerMap.values()]
    .map((entry) => ({
      key: entry.provider === null ? 'unknown' : `provider:${entry.provider}`,
      provider: entry.provider,
      apps: [...entry.apps].sort(compareText),
      implementations: [...entry.implementations.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id)),
      categories: CATEGORY_ORDER.filter((category) =>
        entry.categories.has(category),
      ),
      observationCount: entry.observationCount,
      unresolvedObservations: entry.unresolvedObservations,
    }))
    .sort(
      (a, b) =>
        compareNumberDescending(a.apps.length, b.apps.length) ||
        compareNumberDescending(a.observationCount, b.observationCount) ||
        compareText(a.provider ?? '\uffff', b.provider ?? '\uffff'),
    );

  const relationships: DashboardRelationship[] = [...relationshipMap.values()]
    .map((entry) => ({
      key: `${entry.packageName}\u0000${implementationKey(entry.implementation)}`,
      appId: entry.appId,
      appName: entry.appName,
      packageName: entry.packageName,
      implementation: entry.implementation,
      findings: entry.findings,
      observationCount: entry.findings.length,
      presence: presenceCountsFrom(entry.findings),
      coverage: coverageCountsFrom(entry.findings),
      evidenceScopes: evidenceScopesFrom(entry.findings),
    }))
    .sort(
      (a, b) =>
        compareText(a.appName, b.appName) ||
        compareText(a.packageName, b.packageName) ||
        compareText(
          a.implementation?.name ?? '\uffff',
          b.implementation?.name ?? '\uffff',
        ),
    );

  const appLinks = apps.map((app) => ({
    appId: app.appId,
    appName: app.appName,
    packageName: app.packageName,
  }));

  return {
    id: definition.id,
    label: definition.label,
    shortLabel: definition.shortLabel,
    description: definition.description,
    findings: scopedFindings,
    apps,
    implementations,
    providers,
    relationships,
    filterOptions: buildFilterOptions(scopedFindings, appLinks),
    presence: presenceCountsFrom(scopedFindings),
    coverage: coverageCountsFrom(scopedFindings),
    researchApps: researchPackages.size,
    catalogAppsInScope: catalogPackages.size,
    catalogAppsWithResearch: [...catalogPackages].filter((packageName) =>
      researchPackages.has(packageName),
    ).length,
    catalogAppsWithoutResearch: [...catalogPackages].filter(
      (packageName) => !researchPackages.has(packageName),
    ).length,
    researchAppsOutsideCatalog: [...researchPackages].filter(
      (packageName) => !catalogPackages.has(packageName),
    ).length,
    unknownImplementation: buildUnknownImplementation(scopedFindings),
  };
}

export function buildDashboardScopes(
  view: InsightsAvailableView,
): readonly DashboardScopeModel[] {
  return DASHBOARD_SCOPES.map((scope) => buildDashboardScope(view, scope.id));
}

export interface AtlasFilterState {
  readonly category: string;
  readonly party: string;
  readonly app: string;
  readonly version: string;
  readonly coverage: string;
  readonly evidence: string;
}

export const EMPTY_ATLAS_FILTERS: AtlasFilterState = {
  category: 'all',
  party: 'all',
  app: 'all',
  version: 'all',
  coverage: 'all',
  evidence: 'all',
};

export interface AtlasFilterFields {
  readonly category: string;
  readonly party: string;
  readonly app: string;
  readonly version: string;
  readonly coverage: string;
  readonly evidence: string;
}

export function matchesAtlasFilters(
  fields: AtlasFilterFields,
  filters: AtlasFilterState,
): boolean {
  return (
    (filters.category === 'all' || fields.category === filters.category) &&
    (filters.party === 'all' || fields.party === filters.party) &&
    (filters.app === 'all' || fields.app === filters.app) &&
    (filters.version === 'all' || fields.version === filters.version) &&
    (filters.coverage === 'all' || fields.coverage === filters.coverage) &&
    (filters.evidence === 'all' || fields.evidence === filters.evidence)
  );
}

export function atlasRowFields(
  finding: InsightsFindingView,
): AtlasFilterFields {
  return {
    category: implementationCategory(finding.implementation),
    party: implementationParty(finding.implementation),
    app: finding.packageName,
    version: findingVersionKey(finding),
    coverage: finding.coverage.status,
    evidence: finding.evidence.scope,
  };
}

/** Link helpers live beside the dashboard model so every surface agrees. */
export function appXrayHref(appId: string | null): string | null {
  return appId === null || appId.length === 0
    ? null
    : `/apps/${encodeURIComponent(appId)}#app-xray`;
}

export function insightsAppHref(packageName: string): string {
  return `/insights?app=${encodeURIComponent(packageName)}`;
}

export interface AtlasGraphNode {
  readonly key: string;
  readonly label: string;
  readonly fullLabel: string;
  readonly subtitle: string;
  readonly kind: 'app' | 'implementation';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AtlasGraphEdge {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly observationCount: number;
  readonly scopes: readonly EvidenceScope[];
  readonly label: string;
}

export interface AtlasGraph {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly AtlasGraphNode[];
  readonly edges: readonly AtlasGraphEdge[];
  readonly omittedApps: number;
  readonly omittedImplementations: number;
  readonly omittedRelationships: number;
  readonly totalRelationships: number;
}

export interface AtlasGraphOptions {
  readonly maxApps?: number;
  readonly maxImplementations?: number;
  readonly width?: number;
  readonly rowHeight?: number;
  readonly marginY?: number;
  readonly nodeWidth?: number;
}

function truncateLabel(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Bipartite app → implementation overview. Edges are documented/observed
 * relationships only, never traffic flow. Caps keep labels legible; the table
 * beside the diagram lists every accepted observation.
 */
export function buildAtlasGraph(
  relationships: readonly DashboardRelationship[],
  options: AtlasGraphOptions = {},
): AtlasGraph {
  const maxApps = options.maxApps ?? DASHBOARD_LIMITS.atlasApps;
  const maxImplementations =
    options.maxImplementations ?? DASHBOARD_LIMITS.atlasImplementations;
  const width = options.width ?? 760;
  const rowHeight = options.rowHeight ?? 44;
  const marginY = options.marginY ?? 22;
  const nodeWidth = options.nodeWidth ?? 210;

  const appTotals = new Map<
    string,
    { app: DashboardRelationship; observations: number }
  >();
  for (const relationship of relationships) {
    const existing = appTotals.get(relationship.packageName);
    if (existing === undefined) {
      appTotals.set(relationship.packageName, {
        app: relationship,
        observations: relationship.observationCount,
      });
    } else {
      existing.observations += relationship.observationCount;
    }
  }
  const selectedApps = [...appTotals.values()]
    .sort(
      (a, b) =>
        compareNumberDescending(a.observations, b.observations) ||
        compareText(a.app.appName, b.app.appName) ||
        compareText(a.app.packageName, b.app.packageName),
    )
    .slice(0, Math.max(0, maxApps));
  const selectedPackageSet = new Set(
    selectedApps.map((entry) => entry.app.packageName),
  );

  const implementationTotals = new Map<
    string,
    {
      implementation: PublicImplementation | null;
      observations: number;
      apps: Set<string>;
    }
  >();
  for (const relationship of relationships) {
    if (!selectedPackageSet.has(relationship.packageName)) continue;
    const key = implementationKey(relationship.implementation);
    const existing = implementationTotals.get(key);
    if (existing === undefined) {
      implementationTotals.set(key, {
        implementation: relationship.implementation,
        observations: relationship.observationCount,
        apps: new Set([relationship.packageName]),
      });
    } else {
      existing.observations += relationship.observationCount;
      existing.apps.add(relationship.packageName);
    }
  }
  const selectedImplementations = [...implementationTotals.entries()]
    .sort(
      (a, b) =>
        compareNumberDescending(a[1].apps.size, b[1].apps.size) ||
        compareNumberDescending(a[1].observations, b[1].observations) ||
        compareText(
          a[1].implementation?.name ?? '\uffff',
          b[1].implementation?.name ?? '\uffff',
        ),
    )
    .slice(0, Math.max(0, maxImplementations));
  const selectedImplementationSet = new Set(
    selectedImplementations.map(([key]) => key),
  );

  const graphHeight =
    Math.max(selectedApps.length, selectedImplementations.length) * rowHeight +
    marginY * 2;

  const appNodeY = new Map<string, number>();
  const implementationNodeY = new Map<string, number>();
  const nodes: AtlasGraphNode[] = [];
  selectedApps.forEach((entry, index) => {
    const y = marginY + index * rowHeight;
    appNodeY.set(entry.app.packageName, y + rowHeight / 2 - 6);
    nodes.push({
      key: `app:${entry.app.packageName}`,
      label: truncateLabel(entry.app.appName, 26),
      fullLabel: `${entry.app.appName} (${entry.app.packageName})`,
      subtitle: `${entry.observations} observation${entry.observations === 1 ? '' : 's'}`,
      kind: 'app',
      x: 8,
      y,
      width: nodeWidth,
      height: 26,
    });
  });
  selectedImplementations.forEach(([key, entry], index) => {
    const implementation = entry.implementation;
    const name = implementation?.name ?? 'Unknown implementation';
    const y = marginY + index * rowHeight;
    implementationNodeY.set(key, y + rowHeight / 2 - 6);
    nodes.push({
      key,
      label: truncateLabel(name, 26),
      fullLabel: implementation
        ? `${name} · ${implementation.provider ?? 'Provider unknown'}`
        : 'Unknown implementation · provider unresolved',
      subtitle:
        implementation === null
          ? `${entry.apps.size} app${entry.apps.size === 1 ? '' : 's'} · unresolved`
          : `${entry.apps.size} app${entry.apps.size === 1 ? '' : 's'} · ${implementation.provider ?? 'provider unknown'}`,
      kind: 'implementation',
      x: width - nodeWidth - 8,
      y,
      width: nodeWidth,
      height: 26,
    });
  });

  const edges: AtlasGraphEdge[] = [];
  for (const relationship of relationships) {
    const implementation = implementationKey(relationship.implementation);
    if (!selectedPackageSet.has(relationship.packageName)) continue;
    if (!selectedImplementationSet.has(implementation)) continue;
    const y1 = appNodeY.get(relationship.packageName);
    const y2 = implementationNodeY.get(implementation);
    if (y1 === undefined || y2 === undefined) continue;
    edges.push({
      key: relationship.key,
      from: `app:${relationship.packageName}`,
      to: implementation,
      x1: nodeWidth + 10,
      y1,
      x2: width - nodeWidth - 10,
      y2,
      observationCount: relationship.observationCount,
      scopes: relationship.evidenceScopes,
      label: `${relationship.appName} → ${
        relationship.implementation?.name ?? 'Unknown implementation'
      }; ${relationship.observationCount} observation${
        relationship.observationCount === 1 ? '' : 's'
      }; evidence ${relationship.evidenceScopes
        .map((scope) => evidenceScopeLabel(scope).toLowerCase())
        .join(', ')}`,
    });
  }

  return {
    width,
    height: graphHeight,
    nodes,
    edges,
    omittedApps: appTotals.size - selectedApps.length,
    omittedImplementations:
      implementationTotals.size - selectedImplementations.length,
    omittedRelationships: relationships.length - edges.length,
    totalRelationships: relationships.length,
  };
}

export function presenceCountsText(counts: PresenceCounts): string {
  const parts = PRESENCE_ORDER.filter((presence) => counts[presence] > 0).map(
    (presence) => `${PRESENCE_ABBREVIATIONS[presence]}${counts[presence]}`,
  );
  return parts.length === 0 ? '—' : parts.join(' ');
}

export function presenceCountsLabel(counts: PresenceCounts): string {
  const parts = PRESENCE_ORDER.filter((presence) => counts[presence] > 0).map(
    (presence) => `${presenceLabel(presence)} ${counts[presence]}`,
  );
  return parts.length === 0 ? MISSING_OBSERVATION_LABEL : parts.join(' · ');
}

export function presenceBreakdownLabel(counts: PresenceCounts): string {
  return PRESENCE_ORDER.map(
    (presence) => `${presenceLabel(presence)} ${counts[presence]}`,
  ).join(' · ');
}

export function coverageBreakdownLabel(counts: CoverageCounts): string {
  return [
    `Targeted ${counts.targeted}`,
    `Partial ${counts.partial}`,
    `Not addressed ${counts.notAddressed}`,
    `Unknown ${counts.unknown}`,
  ].join(' · ');
}

export interface DashboardMatrixCell {
  readonly presence: PresenceCounts;
  readonly coverage: CoverageCounts;
  readonly observationCount: number;
  readonly label: string;
  readonly ariaLabel: string;
}

export interface DashboardMatrixColumn {
  readonly key: string;
  readonly label: string;
  readonly provider: string | null;
  readonly category: Category | 'unknown';
  readonly party: Party;
  readonly observationCount: number;
  readonly distinctAppCount: number;
  readonly unknown: boolean;
}

export interface DashboardMatrixRow extends DashboardAppLink {
  readonly hasResearch: boolean;
  readonly observationCount: number;
  readonly implementationCount: number;
  readonly cells: Readonly<Record<string, DashboardMatrixCell | null>>;
}

export interface DashboardMatrix {
  readonly columns: readonly DashboardMatrixColumn[];
  readonly rows: readonly DashboardMatrixRow[];
  readonly appCount: number;
  readonly implementationCount: number;
  readonly omittedApps: number;
  readonly omittedImplementations: number;
  readonly columnObservationTotals: Readonly<Record<string, number>>;
}

export interface DashboardMatrixOptions {
  readonly maxApps?: number;
  readonly maxImplementations?: number;
}

/**
 * App × implementation heatmap data. Every pair is explicit: a value carries
 * observed presence counts, while `null` means no accepted observation exists
 * for that pair in this scope. No cell is inferred from another version.
 */
export function buildDashboardMatrix(
  model: DashboardScopeModel,
  options: DashboardMatrixOptions = {},
): DashboardMatrix {
  const maxApps = options.maxApps ?? DASHBOARD_LIMITS.matrixApps;
  const maxImplementations =
    options.maxImplementations ?? DASHBOARD_LIMITS.matrixImplementations;

  const knownColumns: DashboardMatrixColumn[] = model.implementations
    .slice(0, Math.max(0, maxImplementations))
    .map((implementation) => ({
      key: `impl:${implementation.id}`,
      label: implementation.name,
      provider: implementation.provider,
      category: implementation.category,
      party: implementation.party,
      observationCount: implementation.observationCount,
      distinctAppCount: implementation.distinctAppCount,
      unknown: false,
    }));
  const columns: DashboardMatrixColumn[] = [...knownColumns];
  if (model.unknownImplementation !== null) {
    columns.push({
      key: 'unknown',
      label: 'Unknown implementation',
      provider: null,
      category: 'unknown',
      party: 'unknown',
      observationCount: model.unknownImplementation.observationCount,
      distinctAppCount: model.unknownImplementation.distinctAppCount,
      unknown: true,
    });
  }

  const relationshipByPair = new Map(
    model.relationships.map((relationship) => [
      `${relationship.packageName}\u0000${implementationKey(relationship.implementation)}`,
      relationship,
    ]),
  );

  const sortedApps = [...model.apps].sort(
    (a, b) =>
      Number(b.hasResearch) - Number(a.hasResearch) ||
      compareNumberDescending(a.observationCount, b.observationCount) ||
      compareText(a.appName, b.appName) ||
      compareText(a.packageName, b.packageName),
  );
  const shownApps = sortedApps.slice(0, Math.max(0, maxApps));
  const rows: DashboardMatrixRow[] = shownApps.map((app) => {
    const cells: Record<string, DashboardMatrixCell | null> = {};
    let observedImplementations = 0;
    for (const column of columns) {
      const relationship = relationshipByPair.get(
        `${app.packageName}\u0000${column.key}`,
      );
      if (relationship === undefined) {
        cells[column.key] = null;
        continue;
      }
      observedImplementations += 1;
      cells[column.key] = {
        presence: relationship.presence,
        coverage: relationship.coverage,
        observationCount: relationship.observationCount,
        label: presenceCountsText(relationship.presence),
        ariaLabel: presenceCountsLabel(relationship.presence),
      };
    }
    return {
      appId: app.appId,
      appName: app.appName,
      packageName: app.packageName,
      hasResearch: app.hasResearch,
      observationCount: app.observationCount,
      implementationCount: observedImplementations,
      cells,
    };
  });

  const columnObservationTotals: Record<string, number> = {};
  for (const column of columns) {
    columnObservationTotals[column.key] = rows.reduce(
      (total, row) => total + (row.cells[column.key]?.observationCount ?? 0),
      0,
    );
  }

  return {
    columns,
    rows,
    appCount: model.apps.length,
    implementationCount:
      model.implementations.length +
      (model.unknownImplementation === null ? 0 : 1),
    omittedApps: model.apps.length - rows.length,
    omittedImplementations: model.implementations.length - knownColumns.length,
    columnObservationTotals,
  };
}

export function prevalencePercent(count: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.max(0, Math.min(100, (count / denominator) * 100));
}

export interface CompareEntry {
  readonly id: string;
  readonly name: string;
  readonly providerLabel: string;
  readonly categoryLabel: string;
  readonly partyLabel: string;
  readonly distinctApps: number;
  readonly observations: number;
  readonly versions: number;
  readonly citations: number;
  readonly presenceText: string;
  readonly coverageText: string;
}

export function buildCompareEntries(
  model: DashboardScopeModel,
): readonly CompareEntry[] {
  return model.implementations.map((implementation) => ({
    id: implementation.id,
    name: implementation.name,
    providerLabel: implementation.provider ?? 'Provider unknown',
    categoryLabel: categoryLabel(implementation.category),
    partyLabel: partyLabel(implementation.party),
    distinctApps: implementation.distinctAppCount,
    observations: implementation.observationCount,
    versions: implementation.distinctVersionCount,
    citations: implementation.citations.length,
    presenceText: presenceBreakdownLabel(implementation.presence),
    coverageText: coverageBreakdownLabel(implementation.coverage),
  }));
}

export interface TreemapInput {
  readonly key: string;
  readonly value: number;
}

export interface TreemapTile extends TreemapInput {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Deterministic binary-split treemap. Tiles tile the whole rectangle exactly;
 * the renderer insets strokes for legibility. Values must be positive.
 */
export function layoutTreemap(
  items: readonly TreemapInput[],
  width: number,
  height: number,
): readonly TreemapTile[] {
  const positive = items.filter((item) => item.value > 0);
  if (positive.length === 0 || width <= 0 || height <= 0) return [];
  const sorted = [...positive].sort(
    (a, b) =>
      compareNumberDescending(a.value, b.value) || compareText(a.key, b.key),
  );
  const tiles: TreemapTile[] = [];

  function place(
    entries: readonly TreemapInput[],
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    if (entries.length === 0) return;
    if (entries.length === 1) {
      const entry = entries[0]!;
      tiles.push({ ...entry, x, y, width: w, height: h });
      return;
    }
    const total = entries.reduce((sum, entry) => sum + entry.value, 0);
    let accumulated = 0;
    let split = 1;
    for (; split < entries.length; split += 1) {
      accumulated += entries[split - 1]!.value;
      if (accumulated >= total / 2) break;
    }
    const left = entries.slice(0, split);
    const right = entries.slice(split);
    if (right.length === 0) {
      tiles.push({ ...entries[0]!, x, y, width: w, height: h });
      return;
    }
    const leftTotal = left.reduce((sum, entry) => sum + entry.value, 0);
    const ratio = leftTotal / total;
    if (w >= h) {
      place(left, x, y, w * ratio, h);
      place(right, x + w * ratio, y, w * (1 - ratio), h);
    } else {
      place(left, x, y, w, h * ratio);
      place(right, x, y + h * ratio, w, h * (1 - ratio));
    }
  }

  place(sorted, 0, 0, width, height);
  return tiles;
}

export interface ProviderTreemapTile extends TreemapTile {
  readonly provider: string | null;
  readonly apps: number;
}

export interface ProviderTreemap {
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly ProviderTreemapTile[];
  readonly omittedProviders: number;
  readonly providerCount: number;
}

export interface ProviderTreemapOptions {
  readonly width?: number;
  readonly height?: number;
  readonly maxProviders?: number;
}

export function buildProviderTreemap(
  providers: readonly DashboardProvider[],
  options: ProviderTreemapOptions = {},
): ProviderTreemap {
  const width = options.width ?? 720;
  const height = options.height ?? 280;
  const maxProviders = options.maxProviders ?? DASHBOARD_LIMITS.providers;
  const shown = providers.slice(0, Math.max(0, maxProviders));
  const tiles = layoutTreemap(
    shown.map((provider) => ({
      key: provider.key,
      value: provider.apps.length,
    })),
    width,
    height,
  );
  const providersByKey = new Map(
    shown.map((provider) => [provider.key, provider]),
  );
  return {
    width,
    height,
    tiles: tiles.map((tile) => {
      const provider = providersByKey.get(tile.key);
      return {
        ...tile,
        provider: provider?.provider ?? null,
        apps: provider?.apps.length ?? 0,
      };
    }),
    omittedProviders: providers.length - shown.length,
    providerCount: providers.length,
  };
}
