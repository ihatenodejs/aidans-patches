import type {
  Category,
  CoverageLevel,
  InsightsAvailableView,
  InsightsFindingView,
  InsightsResearchState,
  InsightsTargetSupport,
  Presence,
  PublicPatchReference,
} from './insights';
import type { Patch } from './types';
import {
  CATEGORY_COLORS,
  CATEGORY_ORDER,
  categoryLabel,
  resolveReferencedPatch,
} from './app-xray';
import {
  matchesOptionPredicate,
  type OptionValue,
  type PredicateOption,
} from './option-predicate';
import type {
  AtlasFilterState,
  DashboardScopeId,
  DashboardScopeModel,
} from './insights-dashboard';
import { COVERAGE_ORDER, PRESENCE_ORDER } from './insights-dashboard';

/**
 * Plan 16 presentation models. Everything is derived from the validated plan
 * 13 view and the plan 15 scope model; no raw research record is read and no
 * traffic, installation or privacy-risk number is produced.
 */

export const ADVANCED_LIMITS = {
  timelineApps: 10,
  universeImplementations: 14,
  calendarMonths: 12,
} as const;

export const APP_RELEASE_DATE_NOTE =
  'App release dates are not recorded in this public dataset. Dates shown here are the research review dates attached to accepted observations.';

export const RELATIONSHIP_NOT_FLOW_NOTE =
  'Arrows describe a recorded category → implementation → provider relationship supported by accepted evidence. They are not network requests, data flows, installs or traffic.';

export const FINGERPRINT_NOTE =
  'Bars are observation counts by category. The axis is an explicit count axis; the fingerprint is not a privacy or risk score.';

export const SIMULATOR_NOTE =
  'The original column is the accepted research basis, not an unpatched app runtime. The patched column shows observations whose declared option predicate matches the selected configuration. It is not a traffic measurement and gives no bypass guidance.';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const WEEKDAY_NAMES = [
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
] as const;

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumberDescending(a: number, b: number): number {
  return b - a;
}

function utf8Compare(a: string, b: string): number {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return left.length - right.length;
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
      const compared = utf8Compare(normalizedLeft, normalizedRight);
      if (compared !== 0) return compared;
    } else {
      const compared = utf8Compare(leftPart, rightPart);
      if (compared !== 0) return compared;
    }
  }
  return left.length - right.length;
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

function isoDate(value: string): string | null {
  const date = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
}

function uniqueSorted<T extends string>(
  values: Iterable<T>,
  order?: readonly T[],
): T[] {
  const set = new Set(values);
  if (order !== undefined) return order.filter((value) => set.has(value));
  return [...set].sort(compareText);
}

export interface VersionSnapshotImplementation {
  readonly key: string;
  readonly implementationId: string | null;
  readonly name: string;
  readonly provider: string | null;
  readonly category: Category | 'unknown';
  readonly presences: readonly Presence[];
  readonly coverage: readonly CoverageLevel[];
  readonly observations: number;
}

export interface VersionSnapshot {
  readonly key: string;
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
  readonly version: string;
  readonly support: InsightsTargetSupport;
  /** Accepted research review dates, separate from app release dates. */
  readonly researchDates: readonly string[];
  readonly latestResearchDate: string | null;
  readonly appReleaseDate: null;
  readonly acceptedFindings: number;
  readonly withheld: number;
  readonly researchState: InsightsResearchState;
  readonly implementations: readonly VersionSnapshotImplementation[];
}

export interface VersionTimelineApp {
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
  readonly acceptedFindings: number;
  readonly snapshots: readonly VersionSnapshot[];
}

export interface VersionTimeline {
  readonly apps: readonly VersionTimelineApp[];
  readonly snapshots: readonly VersionSnapshot[];
  readonly defaultFromKey: string | null;
  readonly defaultToKey: string | null;
  readonly omittedApps: number;
  readonly totalApps: number;
  readonly releaseDateNote: string;
}

function versionSnapshot(
  app: InsightsAvailableView['apps'][number],
  version: InsightsAvailableView['apps'][number]['versions'][number],
): VersionSnapshot {
  const findings = new Map<string, InsightsFindingView>();
  for (const variant of version.variants) {
    for (const artifact of variant.artifacts) {
      for (const finding of artifact.findings) {
        if (!findings.has(finding.id)) findings.set(finding.id, finding);
      }
    }
  }
  const accepted = [...findings.values()];
  const researchDates = uniqueSorted(
    accepted
      .map((finding) => isoDate(finding.review.decidedAt))
      .filter((date): date is string => date !== null),
  );

  const implementations = new Map<
    string,
    {
      implementationId: string | null;
      name: string;
      provider: string | null;
      category: Category | 'unknown';
      presences: Set<Presence>;
      coverage: Set<CoverageLevel>;
      observations: number;
    }
  >();
  for (const finding of accepted) {
    const key =
      finding.implementation === null
        ? 'unknown'
        : `impl:${finding.implementation.id}`;
    let entry = implementations.get(key);
    if (entry === undefined) {
      entry = {
        implementationId: finding.implementation?.id ?? null,
        name: finding.implementation?.name ?? 'Unknown implementation',
        provider: finding.implementation?.provider ?? null,
        category: finding.implementation?.category ?? 'unknown',
        presences: new Set(),
        coverage: new Set(),
        observations: 0,
      };
      implementations.set(key, entry);
    }
    entry.presences.add(finding.presence);
    entry.coverage.add(finding.coverage.status);
    entry.observations += 1;
  }

  return {
    key: `${app.packageName}|${version.version}`,
    appId: app.appId,
    appName: app.appName,
    packageName: app.packageName,
    version: version.version,
    support: version.support,
    researchDates,
    latestResearchDate: researchDates.at(-1) ?? null,
    appReleaseDate: null,
    acceptedFindings: accepted.length,
    withheld: version.withheld,
    researchState: researchState(accepted.length, version.withheld),
    implementations: [...implementations.entries()]
      .map(([key, entry]) => ({
        key,
        implementationId: entry.implementationId,
        name: entry.name,
        provider: entry.provider,
        category: entry.category,
        presences: uniqueSorted(entry.presences, PRESENCE_ORDER),
        coverage: uniqueSorted(entry.coverage, COVERAGE_ORDER),
        observations: entry.observations,
      }))
      .sort((a, b) => compareText(a.name, b.name) || compareText(a.key, b.key)),
  };
}

/**
 * Version snapshots for one explicit research scope. Every scoped version is
 * represented, including versions with no accepted observation, so a gap is
 * unknown rather than silently absent.
 */
export function buildVersionTimeline(
  view: InsightsAvailableView,
  scope: DashboardScopeId,
  options: { readonly maxApps?: number } = {},
): VersionTimeline {
  const maxApps = options.maxApps ?? ADVANCED_LIMITS.timelineApps;
  const appEntries: VersionTimelineApp[] = [];
  for (const app of view.apps) {
    const versions = app.versions.filter(
      (version) => scope === 'all' || version.support === 'supported',
    );
    if (versions.length === 0) continue;
    const snapshots = versions
      .map((version) => versionSnapshot(app, version))
      .sort(
        (a, b) =>
          compareVersionNames(a.version, b.version) ||
          compareText(a.version, b.version),
      );
    const acceptedFindings = snapshots.reduce(
      (total, snapshot) => total + snapshot.acceptedFindings,
      0,
    );
    const withheld = snapshots.reduce(
      (total, snapshot) => total + snapshot.withheld,
      0,
    );
    if (acceptedFindings === 0 && withheld === 0) continue;
    appEntries.push({
      appId: app.appId,
      appName: app.appName,
      packageName: app.packageName,
      acceptedFindings,
      snapshots,
    });
  }
  appEntries.sort(
    (a, b) =>
      compareNumberDescending(a.acceptedFindings, b.acceptedFindings) ||
      compareText(a.appName, b.appName) ||
      compareText(a.packageName, b.packageName),
  );
  const shownApps = appEntries.slice(0, Math.max(0, maxApps));
  const snapshots = shownApps.flatMap((app) => app.snapshots);

  const defaultApp =
    shownApps.find(
      (app) =>
        app.snapshots.filter((snapshot) => snapshot.acceptedFindings > 0)
          .length >= 2,
    ) ??
    shownApps.find((app) => app.snapshots.length >= 2) ??
    shownApps[0] ??
    null;
  const researchedSnapshots =
    defaultApp === null
      ? []
      : defaultApp.snapshots.filter(
          (snapshot) => snapshot.acceptedFindings > 0,
        );
  const defaultPool =
    researchedSnapshots.length >= 2
      ? researchedSnapshots
      : (defaultApp?.snapshots ?? []);
  const defaultFrom = defaultPool.at(-2) ?? defaultPool.at(-1) ?? null;
  const defaultTo = defaultPool.at(-1) ?? null;

  return {
    apps: shownApps,
    snapshots,
    defaultFromKey: defaultFrom?.key ?? null,
    defaultToKey: defaultTo?.key ?? null,
    omittedApps: appEntries.length - shownApps.length,
    totalApps: appEntries.length,
    releaseDateNote: APP_RELEASE_DATE_NOTE,
  };
}

export type VersionTransition =
  | 'added'
  | 'no-longer-observed'
  | 'now-not-detected-in-scope'
  | 'presence-unknown'
  | 'presence-changed'
  | 'coverage-changed'
  | 'unchanged';

export const VERSION_TRANSITION_ORDER: readonly VersionTransition[] = [
  'added',
  'no-longer-observed',
  'now-not-detected-in-scope',
  'presence-unknown',
  'presence-changed',
  'coverage-changed',
  'unchanged',
];

export function versionTransitionLabel(transition: VersionTransition): string {
  switch (transition) {
    case 'added':
      return 'Added observation';
    case 'no-longer-observed':
      return 'No longer documented';
    case 'now-not-detected-in-scope':
      return 'Confirmed not detected in scope';
    case 'presence-unknown':
      return 'Presence now unknown';
    case 'presence-changed':
      return 'Presence changed';
    case 'coverage-changed':
      return 'Coverage changed';
    case 'unchanged':
      return 'Unchanged';
  }
}

export function versionTransitionDescription(
  transition: VersionTransition,
): string {
  switch (transition) {
    case 'added':
      return 'Accepted observation in the newer snapshot only. The older snapshot has no accepted observation of this implementation; that gap is not proof of absence.';
    case 'no-longer-observed':
      return 'Recorded in the older snapshot and no accepted observation in the newer one. Absence from newer research is not a confirmed removal.';
    case 'now-not-detected-in-scope':
      return 'The newer snapshot records “not detected in scope” where the older snapshot did not. This is bounded by the reviewed artifact and method.';
    case 'presence-unknown':
      return 'The newer snapshot records an unknown presence that the older snapshot did not. Unknown is missing evidence, not a negative result.';
    case 'presence-changed':
      return 'The recorded presence states differ between the two snapshots.';
    case 'coverage-changed':
      return 'The declared patch coverage states differ between the two snapshots. Coverage is not measured traffic suppression.';
    case 'unchanged':
      return 'The recorded presence and coverage states are unchanged. Observation counts can still differ.';
  }
}

export interface VersionDiffEntry {
  readonly key: string;
  readonly name: string;
  readonly provider: string | null;
  readonly category: Category | 'unknown';
  readonly transitions: readonly VersionTransition[];
  readonly before: VersionSnapshotImplementation | null;
  readonly after: VersionSnapshotImplementation | null;
  readonly summary: string;
}

export interface VersionDiff {
  readonly from: VersionSnapshot;
  readonly to: VersionSnapshot;
  readonly entries: readonly VersionDiffEntry[];
  readonly counts: Readonly<Record<VersionTransition, number>>;
}

function sameValues<T extends string>(
  left: readonly T[],
  right: readonly T[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function hasPositivePresence(
  implementation: VersionSnapshotImplementation,
): boolean {
  return implementation.presences.some(
    (presence) =>
      presence === 'documented' ||
      presence === 'static-detected' ||
      presence === 'runtime-observed',
  );
}

function diffEntry(
  key: string,
  before: VersionSnapshotImplementation | null,
  after: VersionSnapshotImplementation | null,
): VersionDiffEntry {
  const sample = before ?? after!;
  const transitions: VersionTransition[] = [];
  if (before === null) {
    transitions.push('added');
  } else if (after === null) {
    transitions.push('no-longer-observed');
  } else {
    const beforePresence = new Set(before.presences);
    const afterPresence = new Set(after.presences);
    if (
      afterPresence.has('not-detected-in-scope') &&
      !beforePresence.has('not-detected-in-scope') &&
      hasPositivePresence(before)
    ) {
      transitions.push('now-not-detected-in-scope');
    } else if (afterPresence.has('unknown') && !beforePresence.has('unknown')) {
      transitions.push('presence-unknown');
    } else if (!sameValues(before.presences, after.presences)) {
      transitions.push('presence-changed');
    }
    if (!sameValues(before.coverage, after.coverage))
      transitions.push('coverage-changed');
    if (transitions.length === 0) transitions.push('unchanged');
  }
  return {
    key,
    name: sample.name,
    provider: sample.provider,
    category: sample.category,
    transitions,
    before,
    after,
    summary: transitions.map(versionTransitionLabel).join(' · '),
  };
}

/**
 * Compares two version snapshots by implementation identity. Transitions stay
 * explicit; a missing newer observation is “no longer documented”, never a
 * confirmed removal.
 */
export function diffVersionSnapshots(
  from: VersionSnapshot,
  to: VersionSnapshot,
): VersionDiff {
  const beforeByKey = new Map(
    from.implementations.map((implementation) => [
      implementation.key,
      implementation,
    ]),
  );
  const afterByKey = new Map(
    to.implementations.map((implementation) => [
      implementation.key,
      implementation,
    ]),
  );
  const keys = new Set([...beforeByKey.keys(), ...afterByKey.keys()]);
  const entries = [...keys]
    .map((key) =>
      diffEntry(key, beforeByKey.get(key) ?? null, afterByKey.get(key) ?? null),
    )
    .sort(
      (a, b) =>
        VERSION_TRANSITION_ORDER.indexOf(a.transitions[0]!) -
          VERSION_TRANSITION_ORDER.indexOf(b.transitions[0]!) ||
        compareText(a.name, b.name) ||
        compareText(a.key, b.key),
    );
  const counts = Object.fromEntries(
    VERSION_TRANSITION_ORDER.map((transition) => [transition, 0]),
  ) as Record<VersionTransition, number>;
  for (const entry of entries)
    for (const transition of entry.transitions) counts[transition] += 1;
  return { from, to, entries, counts };
}

export interface CategoryFingerprintSlice {
  readonly key: Category | 'unknown';
  readonly label: string;
  readonly color: string;
  readonly observations: number;
  readonly distinctApps: number;
  readonly distinctImplementations: number;
}

export interface CategoryFingerprint {
  readonly slices: readonly CategoryFingerprintSlice[];
  readonly totalObservations: number;
  readonly maxObservationCount: number;
  readonly axisTicks: readonly number[];
  readonly note: string;
}

/**
 * Category fingerprint for one scope. Counts are accepted observations; no
 * aggregate score is derived from them.
 */
export function buildCategoryFingerprint(
  model: DashboardScopeModel,
): CategoryFingerprint {
  const byCategory = new Map<
    Category | 'unknown',
    { observations: number; apps: Set<string>; implementations: Set<string> }
  >();
  for (const finding of model.findings) {
    const key = finding.implementation?.category ?? 'unknown';
    let entry = byCategory.get(key);
    if (entry === undefined) {
      entry = { observations: 0, apps: new Set(), implementations: new Set() };
      byCategory.set(key, entry);
    }
    entry.observations += 1;
    entry.apps.add(finding.packageName);
    if (finding.implementation !== null)
      entry.implementations.add(finding.implementation.id);
  }
  const slices: CategoryFingerprintSlice[] = [];
  for (const category of CATEGORY_ORDER) {
    const entry = byCategory.get(category);
    if (entry === undefined) continue;
    slices.push({
      key: category,
      label: categoryLabel(category),
      color: CATEGORY_COLORS[category],
      observations: entry.observations,
      distinctApps: entry.apps.size,
      distinctImplementations: entry.implementations.size,
    });
  }
  const unknown = byCategory.get('unknown');
  if (unknown !== undefined) {
    slices.push({
      key: 'unknown',
      label: 'Unknown implementation',
      color: CATEGORY_COLORS.unknown,
      observations: unknown.observations,
      distinctApps: unknown.apps.size,
      distinctImplementations: unknown.implementations.size,
    });
  }
  const maxObservationCount = slices.reduce(
    (max, slice) => Math.max(max, slice.observations),
    0,
  );
  return {
    slices,
    totalObservations: model.findings.length,
    maxObservationCount,
    axisTicks:
      maxObservationCount === 0
        ? [0]
        : [0, Math.ceil(maxObservationCount / 2), maxObservationCount].filter(
            (value, index, values) => values.indexOf(value) === index,
          ),
    note: FINGERPRINT_NOTE,
  };
}

export interface ProviderUniverseNode {
  readonly key: string;
  readonly kind: 'category' | 'implementation' | 'provider';
  readonly label: string;
  readonly fullLabel: string;
  readonly category?: Category;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly unknownProvider: boolean;
}

export interface ProviderUniverseLink {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly label: string;
}

export interface ProviderUniverseRow {
  readonly key: string;
  readonly category: Category;
  readonly categoryLabel: string;
  readonly implementationId: string;
  readonly implementationName: string;
  readonly provider: string | null;
  readonly distinctApps: number;
  readonly observations: number;
}

export interface ProviderUniverse {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly ProviderUniverseNode[];
  readonly links: readonly ProviderUniverseLink[];
  readonly rows: readonly ProviderUniverseRow[];
  readonly categoryCount: number;
  readonly implementationCount: number;
  readonly providerCount: number;
  readonly omittedImplementations: number;
  readonly excludedUnresolvedObservations: number;
  readonly note: string;
}

export interface ProviderUniverseOptions {
  readonly maxImplementations?: number;
  readonly width?: number;
  readonly nodeWidth?: number;
  readonly rowHeight?: number;
  readonly marginY?: number;
  readonly gap?: number;
}

/**
 * Three-column category → implementation → provider relationship map. Layout is
 * deterministic; the table beside it lists the exact selected relationships.
 */
export function buildProviderUniverse(
  model: DashboardScopeModel,
  options: ProviderUniverseOptions = {},
): ProviderUniverse {
  const maxImplementations =
    options.maxImplementations ?? ADVANCED_LIMITS.universeImplementations;
  const width = options.width ?? 760;
  const nodeWidth = options.nodeWidth ?? 190;
  const rowHeight = options.rowHeight ?? 44;
  const marginY = options.marginY ?? 22;
  const gap = options.gap ?? 55;
  const selected = model.implementations.slice(
    0,
    Math.max(0, maxImplementations),
  );

  const categories = uniqueSorted(
    selected.map((implementation) => implementation.category),
    CATEGORY_ORDER,
  );
  const providers = uniqueSorted(
    selected.map((implementation) => implementation.provider ?? '\uffff'),
  ).map((provider) => (provider === '\uffff' ? null : provider));
  const providerKey = (provider: string | null): string =>
    provider === null ? 'provider:unknown' : `provider:${provider}`;

  const categoryY = new Map<string, number>();
  const categoryNodes: ProviderUniverseNode[] = categories.map(
    (category, index) => {
      const y = marginY + index * rowHeight;
      const key = `category:${category}`;
      categoryY.set(category, y + 14);
      return {
        key,
        kind: 'category',
        label: categoryLabel(category),
        fullLabel: `Category ${categoryLabel(category)}`,
        category,
        x: 8,
        y,
        width: nodeWidth,
        height: 28,
        unknownProvider: false,
      };
    },
  );
  const implementationX = 8 + nodeWidth + gap;
  const implementationNodes: ProviderUniverseNode[] = selected.map(
    (implementation, index) => {
      const y = marginY + index * rowHeight;
      return {
        key: `impl:${implementation.id}`,
        kind: 'implementation',
        label: implementation.name,
        fullLabel: `${implementation.name} · ${categoryLabel(implementation.category)} · ${
          implementation.provider ?? 'Provider unknown'
        }`,
        category: implementation.category,
        x: implementationX,
        y,
        width: nodeWidth,
        height: 28,
        unknownProvider: implementation.provider === null,
      };
    },
  );
  const providerX = implementationX + nodeWidth + gap;
  const providerNodes: ProviderUniverseNode[] = providers.map(
    (provider, index) => {
      const y = marginY + index * rowHeight;
      const key = providerKey(provider);
      return {
        key,
        kind: 'provider',
        label: provider ?? 'Provider unknown',
        fullLabel:
          provider === null
            ? 'Provider unknown (recorded ownership missing)'
            : `Provider ${provider}`,
        x: providerX,
        y,
        width: nodeWidth,
        height: 28,
        unknownProvider: provider === null,
      };
    },
  );

  const nodes = [...categoryNodes, ...implementationNodes, ...providerNodes];
  const nodeByKey = new Map(nodes.map((node) => [node.key, node]));
  const links: ProviderUniverseLink[] = [];
  for (const implementation of selected) {
    const implementationNode = nodeByKey.get(`impl:${implementation.id}`);
    const categoryNode = nodeByKey.get(`category:${implementation.category}`);
    const providerNode = nodeByKey.get(providerKey(implementation.provider));
    if (
      implementationNode === undefined ||
      categoryNode === undefined ||
      providerNode === undefined
    )
      continue;
    links.push({
      key: `link:${implementation.id}:category`,
      from: categoryNode.key,
      to: implementationNode.key,
      x1: categoryNode.x + categoryNode.width,
      y1: (categoryY.get(implementation.category) ?? categoryNode.y) + 14,
      x2: implementationNode.x,
      y2: implementationNode.y + 14,
      label: `${categoryLabel(implementation.category)} relates to ${implementation.name}; ${implementation.observationCount} observation${
        implementation.observationCount === 1 ? '' : 's'
      }. Not data flow.`,
    });
    links.push({
      key: `link:${implementation.id}:provider`,
      from: implementationNode.key,
      to: providerNode.key,
      x1: implementationNode.x + implementationNode.width,
      y1: implementationNode.y + 14,
      x2: providerNode.x,
      y2: providerNode.y + 14,
      label: `${implementation.name} is recorded with provider ${
        implementation.provider ?? 'unknown'
      }; ${implementation.observationCount} observation${
        implementation.observationCount === 1 ? '' : 's'
      }. Not data flow.`,
    });
  }

  const rowCount = Math.max(
    categories.length,
    selected.length,
    providers.length,
  );
  const height = marginY * 2 + rowCount * rowHeight;
  return {
    width,
    height,
    nodes,
    links,
    rows: selected.map((implementation) => ({
      key: `impl:${implementation.id}`,
      category: implementation.category,
      categoryLabel: categoryLabel(implementation.category),
      implementationId: implementation.id,
      implementationName: implementation.name,
      provider: implementation.provider,
      distinctApps: implementation.distinctAppCount,
      observations: implementation.observationCount,
    })),
    categoryCount: categories.length,
    implementationCount: model.implementations.length,
    providerCount: providers.length,
    omittedImplementations: model.implementations.length - selected.length,
    excludedUnresolvedObservations:
      model.unknownImplementation?.observationCount ?? 0,
    note: RELATIONSHIP_NOT_FLOW_NOTE,
  };
}

export interface ResearchCalendarDay {
  readonly date: string;
  readonly day: number;
  readonly observations: number;
  readonly distinctApps: number;
}

export interface ResearchCalendarMonth {
  readonly key: string;
  readonly label: string;
  readonly year: number;
  readonly month: number;
  readonly days: readonly ResearchCalendarDay[];
  readonly weeks: readonly (ResearchCalendarDay | null)[][];
  readonly observations: number;
}

export interface ResearchCalendar {
  readonly months: readonly ResearchCalendarMonth[];
  readonly totalObservations: number;
  readonly omittedMonths: number;
  readonly monthCount: number;
  readonly weekdays: readonly string[];
  readonly dateBasisNote: string;
}

export interface ResearchCalendarOptions {
  readonly maxMonths?: number;
}

/**
 * Calendar of recorded research review dates. It never invents release,
 * installation or traffic events.
 */
export function buildResearchCalendar(
  model: DashboardScopeModel,
  options: ResearchCalendarOptions = {},
): ResearchCalendar {
  const maxMonths = options.maxMonths ?? ADVANCED_LIMITS.calendarMonths;
  const byDate = new Map<string, { observations: number; apps: Set<string> }>();
  for (const finding of model.findings) {
    const date = isoDate(finding.review.decidedAt);
    if (date === null) continue;
    let entry = byDate.get(date);
    if (entry === undefined) {
      entry = { observations: 0, apps: new Set() };
      byDate.set(date, entry);
    }
    entry.observations += 1;
    entry.apps.add(finding.packageName);
  }

  const byMonth = new Map<string, ResearchCalendarDay[]>();
  for (const [date, entry] of byDate) {
    const [yearText, monthText, dayText] = date.split('-');
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day)
    )
      continue;
    const key = `${yearText}-${monthText}`;
    const days = byMonth.get(key) ?? [];
    days.push({
      date,
      day,
      observations: entry.observations,
      distinctApps: entry.apps.size,
    });
    byMonth.set(key, days);
  }

  const allMonths = [...byMonth.entries()]
    .map(([key, days]) => {
      const sortedDays = [...days].sort((a, b) => compareText(a.date, b.date));
      const [yearText, monthText] = key.split('-');
      const year = Number(yearText);
      const month = Number(monthText);
      const firstWeekday =
        (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
      const weeks: (ResearchCalendarDay | null)[][] = [];
      let week: (ResearchCalendarDay | null)[] = Array.from(
        { length: firstWeekday },
        () => null,
      );
      for (const day of sortedDays) {
        week.push(day);
        if (week.length === 7) {
          weeks.push(week);
          week = [];
        }
      }
      if (week.length > 0) {
        while (week.length < 7) week.push(null);
        weeks.push(week);
      }
      return {
        key,
        label: `${MONTH_NAMES[month - 1] ?? key} ${year}`,
        year,
        month,
        days: sortedDays,
        weeks,
        observations: sortedDays.reduce(
          (total, day) => total + day.observations,
          0,
        ),
      };
    })
    .sort((a, b) => b.year - a.year || b.month - a.month);
  const months = allMonths.slice(0, Math.max(0, maxMonths));
  return {
    months,
    totalObservations: allMonths.reduce(
      (total, month) => total + month.observations,
      0,
    ),
    omittedMonths: allMonths.length - months.length,
    monthCount: allMonths.length,
    weekdays: WEEKDAY_NAMES,
    dateBasisNote:
      'Dates are the recorded review dates of accepted research observations. They are not app release dates, installation dates, session dates or traffic events.',
  };
}

export interface SimulatorFinding {
  readonly id: string;
  readonly implementationId: string | null;
  readonly implementationName: string;
  readonly patchKey: string | null;
  readonly patchName: string | null;
  readonly predicate: Readonly<Record<string, OptionValue>> | null;
  readonly coverageStatus: CoverageLevel;
  readonly patchResolved: boolean;
  readonly support: InsightsTargetSupport;
}

export interface SimulatorGroup {
  readonly key: string;
  readonly appId: string | null;
  readonly appName: string;
  readonly packageName: string;
  readonly version: string;
  readonly support: InsightsTargetSupport;
  readonly findings: readonly SimulatorFinding[];
}

export interface SimulatorOption extends PredicateOption {
  readonly title: string;
  readonly description: string;
}

export interface SimulatorRegistryEntry {
  readonly name: string;
  readonly options: readonly SimulatorOption[];
}

export type SimulatorRegistry = Record<string, SimulatorRegistryEntry>;

export interface SimulatorControl {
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

export interface SimulatorWarning {
  readonly patchName: string;
  readonly optionKey: string;
}

export interface SimulatorStateCounts {
  readonly total: number;
  readonly addressed: number;
  readonly partial: number;
  readonly outside: number;
  readonly unknown: number;
}

export interface SimulatorSummary extends SimulatorStateCounts {
  readonly supported: SimulatorStateCounts;
  readonly historical: SimulatorStateCounts;
  readonly uncatalogued: SimulatorStateCounts;
  readonly groups: Readonly<Record<string, SimulatorStateCounts>>;
}

export interface CoverageSimulator {
  readonly registry: SimulatorRegistry;
  readonly groups: readonly SimulatorGroup[];
  readonly controls: readonly SimulatorControl[];
  readonly warnings: readonly SimulatorWarning[];
  readonly summary: SimulatorSummary;
  readonly unresolvedPatchReferences: number;
  readonly bundleVersion: string;
  readonly datasetRevision: string;
  readonly note: string;
}

export type SimulatorState = 'addressed' | 'partial' | 'outside' | 'unknown';

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function controlType(option: PredicateOption): SimulatorControl['control'] {
  if (option.type === 'boolean') return 'boolean';
  if (option.values !== null && option.values.length > 0) return 'select';
  if (typeof option.default === 'number') return 'number';
  return 'text';
}

function patchKeyFor(
  reference: PublicPatchReference,
  patch: Patch | null,
): string {
  if (patch !== null) return `patch:${patch.id}`;
  if (reference.patchId !== null) return `patch:${reference.patchId}`;
  return `name:${reference.name}`;
}

function emptyStateCounts(): {
  total: number;
  addressed: number;
  partial: number;
  outside: number;
  unknown: number;
} {
  return { total: 0, addressed: 0, partial: 0, outside: 0, unknown: 0 };
}

function addState(
  counts: {
    total: number;
    addressed: number;
    partial: number;
    outside: number;
    unknown: number;
  },
  state: SimulatorState,
): void {
  counts.total += 1;
  counts[state] += 1;
}

/**
 * Evaluates a finding against the selected option values using only declared
 * predicates. It reports equality with a configuration, never blocked traffic.
 */
export function evaluateSimulatorFinding(
  finding: SimulatorFinding,
  registry: SimulatorRegistry,
  selection: Readonly<Record<string, Readonly<Record<string, OptionValue>>>>,
): SimulatorState {
  if (finding.coverageStatus === 'unknown') return 'unknown';
  if (finding.coverageStatus === 'not-addressed') return 'outside';
  if (finding.patchKey === null || finding.patchName === null) return 'unknown';
  if (!finding.patchResolved) return 'unknown';
  const entry = registry[finding.patchKey];
  if (entry === undefined) return 'unknown';
  const selected = selection[finding.patchKey];
  const match = matchesOptionPredicate(
    finding.predicate,
    { name: entry.name, options: entry.options },
    selected === undefined ? {} : { patchOptions: { [entry.name]: selected } },
  );
  if (match === 'unknown' || match === null) return 'unknown';
  if (!match) return 'outside';
  return finding.coverageStatus === 'targeted' ? 'addressed' : 'partial';
}

/** Aggregates simulator state for the server render and client re-evaluation. */
export function summarizeSimulatorGroups(
  groups: readonly SimulatorGroup[],
  registry: SimulatorRegistry,
  selection: Readonly<Record<string, Readonly<Record<string, OptionValue>>>>,
): SimulatorSummary {
  const overall = emptyStateCounts();
  const supported = emptyStateCounts();
  const historical = emptyStateCounts();
  const uncatalogued = emptyStateCounts();
  const groupCounts: Record<string, SimulatorStateCounts> = {};
  for (const group of groups) {
    const counts = emptyStateCounts();
    for (const finding of group.findings) {
      const state = evaluateSimulatorFinding(finding, registry, selection);
      addState(counts, state);
      addState(overall, state);
      if (finding.support === 'supported') addState(supported, state);
      else if (finding.support === 'historical') addState(historical, state);
      else addState(uncatalogued, state);
    }
    groupCounts[group.key] = counts;
  }
  return {
    ...overall,
    supported,
    historical,
    uncatalogued,
    groups: groupCounts,
  };
}

/** Builds the option simulator from declared predicates and patch metadata. */
export function buildCoverageSimulator(
  view: InsightsAvailableView,
  model: DashboardScopeModel,
  patches: readonly Patch[],
): CoverageSimulator {
  const supportByVersion = new Map<string, InsightsTargetSupport>();
  for (const app of view.apps)
    for (const version of app.versions)
      supportByVersion.set(
        `${app.packageName}|${version.version}`,
        version.support,
      );

  const registry: SimulatorRegistry = {};
  const groups = new Map<
    string,
    Omit<SimulatorGroup, 'findings'> & { findings: SimulatorFinding[] }
  >();
  const predicateKeys = new Map<
    string,
    { readonly patchName: string; readonly keys: Set<string> }
  >();
  const warnings: SimulatorWarning[] = [];
  let unresolvedPatchReferences = 0;

  for (const finding of model.findings) {
    const reference = finding.coverage.patch;
    const patch =
      reference === null
        ? null
        : resolveReferencedPatch(reference, {
            appId: finding.appId,
            packageName: finding.packageName,
            patches,
          });
    const patchKey = reference === null ? null : patchKeyFor(reference, patch);
    if (reference !== null && patch === null) unresolvedPatchReferences += 1;
    if (patch !== null && patchKey !== null) {
      registry[patchKey] ??= {
        name: patch.name,
        options: patch.options.map((option) => ({
          key: option.key,
          title: option.title,
          description: option.description,
          type: option.type,
          default: option.default,
          values: option.values,
        })),
      };
    }
    if (patchKey !== null && reference?.optionPredicate != null) {
      let entry = predicateKeys.get(patchKey);
      if (entry === undefined) {
        entry = {
          patchName: patch?.name ?? reference.name,
          keys: new Set(),
        };
        predicateKeys.set(patchKey, entry);
      }
      for (const key of Object.keys(reference.optionPredicate))
        entry.keys.add(key);
    }

    const support =
      supportByVersion.get(`${finding.packageName}|${finding.version}`) ??
      'unknown';
    const groupKey = `${finding.packageName}|${finding.version}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        key: groupKey,
        appId: finding.appId,
        appName: finding.appName,
        packageName: finding.packageName,
        version: finding.version,
        support,
        findings: [],
      };
      groups.set(groupKey, group);
    }
    group.findings.push({
      id: finding.id,
      implementationId: finding.implementation?.id ?? null,
      implementationName:
        finding.implementation?.name ?? 'Unknown implementation',
      patchKey,
      patchName: reference?.name ?? null,
      predicate: reference?.optionPredicate ?? null,
      coverageStatus: finding.coverage.status,
      patchResolved: finding.coverage.patchResolved,
      support,
    });
  }

  const controls: SimulatorControl[] = [];
  for (const [patchKey, entry] of [...predicateKeys.entries()].sort((a, b) =>
    compareText(a[1].patchName, b[1].patchName),
  )) {
    const registryEntry = registry[patchKey];
    if (registryEntry === undefined) continue;
    for (const optionKey of [...entry.keys].sort(compareText)) {
      const option = registryEntry.options.find(
        (candidate) => candidate.key === optionKey,
      );
      if (option === undefined) {
        warnings.push({
          patchName: entry.patchName,
          optionKey,
        });
        continue;
      }
      controls.push({
        patchKey,
        patchName: entry.patchName,
        optionKey,
        id: `sim-${slug(patchKey)}-${slug(optionKey)}`,
        label: `${entry.patchName}: ${option.title}`,
        description: option.description,
        control: controlType(option),
        value: option.default,
        choices: option.values?.map((value) => ({ value, label: value })) ?? [],
      });
    }
  }

  const sortedGroups = [...groups.values()]
    .map((group) => ({
      ...group,
      findings: [...group.findings].sort(
        (a, b) =>
          compareText(a.implementationName, b.implementationName) ||
          compareText(a.patchName ?? '\uffff', b.patchName ?? '\uffff') ||
          compareText(a.id, b.id),
      ),
    }))
    .sort(
      (a, b) =>
        compareText(a.appName, b.appName) ||
        compareText(a.packageName, b.packageName) ||
        compareVersionNames(b.version, a.version),
    );

  return {
    registry,
    groups: sortedGroups,
    controls,
    warnings,
    summary: summarizeSimulatorGroups(sortedGroups, registry, {}),
    unresolvedPatchReferences,
    bundleVersion: view.metadata.bundle.version,
    datasetRevision: view.metadata.dataset.revision.commit,
    note: SIMULATOR_NOTE,
  };
}

export type MatrixSort = 'observations' | 'implementations' | 'name';

export interface DashboardMatrixState {
  readonly app: string;
  readonly category: string;
  readonly sort: MatrixSort;
}

export const EMPTY_MATRIX_STATE: DashboardMatrixState = {
  app: 'all',
  category: 'all',
  sort: 'observations',
};

export interface DashboardCompareState {
  readonly a: string;
  readonly b: string;
}

export interface DashboardUrlState {
  readonly scope: DashboardScopeId;
  readonly atlas: AtlasFilterState;
  readonly matrix: DashboardMatrixState;
  readonly compare: DashboardCompareState | null;
}

export interface DashboardUrlOptions {
  readonly scopes: readonly DashboardScopeId[];
  readonly categories: readonly string[];
  readonly parties: readonly string[];
  readonly apps: readonly string[];
  readonly versions: readonly string[];
  readonly coverage: readonly string[];
  readonly evidence: readonly string[];
  readonly implementations: readonly string[];
}

const MATRIX_SORTS: readonly MatrixSort[] = [
  'observations',
  'implementations',
  'name',
];

function allowedValue<T extends string>(
  value: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  return value !== null && allowed.some((candidate) => candidate === value)
    ? (value as T)
    : fallback;
}

function optionalValue(
  value: string | null,
  allowed: readonly string[],
): string {
  return value !== null && allowed.includes(value) ? value : 'all';
}

/**
 * Validates a dashboard query string against the values this build actually
 * exposes. Unknown or malformed values are ignored, never echoed into the
 * interface.
 */
export function parseDashboardUrlState(
  search: string,
  options: DashboardUrlOptions,
): DashboardUrlState {
  const params = new URLSearchParams(
    search.startsWith('?') ? search.slice(1) : search,
  );
  const compareA = params.get('compareA');
  const compareB = params.get('compareB');
  const compare =
    compareA !== null &&
    compareB !== null &&
    compareA !== compareB &&
    options.implementations.includes(compareA) &&
    options.implementations.includes(compareB)
      ? { a: compareA, b: compareB }
      : null;
  return {
    scope: allowedValue(params.get('scope'), options.scopes, 'supported'),
    atlas: {
      category: optionalValue(params.get('category'), options.categories),
      party: optionalValue(params.get('party'), options.parties),
      app: optionalValue(params.get('app'), options.apps),
      version: optionalValue(params.get('version'), options.versions),
      coverage: optionalValue(params.get('coverage'), options.coverage),
      evidence: optionalValue(params.get('evidence'), options.evidence),
    },
    matrix: {
      app: optionalValue(params.get('mapp'), options.apps),
      category: optionalValue(params.get('mcat'), options.categories),
      sort: allowedValue(
        params.get('msort'),
        MATRIX_SORTS,
        EMPTY_MATRIX_STATE.sort,
      ),
    },
    compare,
  };
}

/** Serializes only non-default, validated state. No personal data is added. */
export function toDashboardSearch(state: DashboardUrlState): string {
  const params = new URLSearchParams();
  if (state.scope !== 'supported') params.set('scope', state.scope);
  if (state.atlas.category !== 'all')
    params.set('category', state.atlas.category);
  if (state.atlas.party !== 'all') params.set('party', state.atlas.party);
  if (state.atlas.app !== 'all') params.set('app', state.atlas.app);
  if (state.atlas.version !== 'all') params.set('version', state.atlas.version);
  if (state.atlas.coverage !== 'all')
    params.set('coverage', state.atlas.coverage);
  if (state.atlas.evidence !== 'all')
    params.set('evidence', state.atlas.evidence);
  if (state.matrix.app !== EMPTY_MATRIX_STATE.app)
    params.set('mapp', state.matrix.app);
  if (state.matrix.category !== EMPTY_MATRIX_STATE.category)
    params.set('mcat', state.matrix.category);
  if (state.matrix.sort !== EMPTY_MATRIX_STATE.sort)
    params.set('msort', state.matrix.sort);
  if (state.compare !== null) {
    params.set('compareA', state.compare.a);
    params.set('compareB', state.compare.b);
  }
  const search = params.toString();
  return search.length === 0 ? '' : `?${search}`;
}
