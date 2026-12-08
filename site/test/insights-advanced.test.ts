import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  buildInsightsView,
  type InsightsAvailableView,
} from '../src/data/insights';
import { buildDashboardScope } from '../src/data/insights-dashboard';
import {
  APP_RELEASE_DATE_NOTE,
  FINGERPRINT_NOTE,
  RELATIONSHIP_NOT_FLOW_NOTE,
  SIMULATOR_NOTE,
  buildCategoryFingerprint,
  buildCoverageSimulator,
  buildProviderUniverse,
  buildResearchCalendar,
  buildVersionTimeline,
  diffVersionSnapshots,
  parseDashboardUrlState,
  summarizeSimulatorGroups,
  toDashboardSearch,
  versionTransitionDescription,
  versionTransitionLabel,
} from '../src/data/insights-advanced';
import {
  insightsFixtureMetadata,
  insightsFixtureMetadataWithUnresearchedApp,
  insightsFixturePatches,
} from './fixtures/insights-metadata';

const siteRoot = path.resolve(import.meta.dirname, '..');
const fixtureExportPath = path.join(
  siteRoot,
  'test/fixtures/insights-export.valid.json',
);
const validExport: unknown = JSON.parse(
  readFileSync(fixtureExportPath, 'utf8'),
);

function availableView(
  metadata: Parameters<typeof buildInsightsView>[1] = insightsFixtureMetadata,
  data: unknown = validExport,
): InsightsAvailableView {
  const view = buildInsightsView(data, metadata);
  assert.equal(view.status, 'available');
  return view as InsightsAvailableView;
}

const urlOptions = {
  scopes: ['supported', 'all'] as const,
  categories: ['analytics', 'diagnostics', 'unknown'],
  parties: ['third-party', 'unknown'],
  apps: ['com.example.reader'],
  versions: ['com.example.reader|3.0.0', 'com.example.reader|1.9.0'],
  coverage: ['targeted', 'partial', 'unknown'],
  evidence: ['documented', 'static', 'runtime'],
  implementations: ['impl-analytics', 'impl-crash'],
};

describe('Plan 16 version timeline and diff', () => {
  it('keeps every scoped version and separates research dates from releases', () => {
    const view = availableView();
    const supported = buildVersionTimeline(view, 'supported');
    const all = buildVersionTimeline(view, 'all');

    assert.equal(supported.apps.length, 1);
    assert.deepEqual(
      supported.snapshots.map((snapshot) => snapshot.version),
      ['2.0.0', '3.0.0'],
    );
    const empty = supported.snapshots[0]!;
    assert.equal(empty.acceptedFindings, 0);
    assert.equal(empty.latestResearchDate, null);
    assert.equal(empty.appReleaseDate, null);
    assert.equal(empty.researchState, 'missing');
    const current = supported.snapshots[1]!;
    assert.equal(current.acceptedFindings, 3);
    assert.equal(current.latestResearchDate, '2026-12-01');
    assert.equal(current.appReleaseDate, null);
    assert.deepEqual(current.researchDates, ['2026-12-01']);
    assert.equal(supported.releaseDateNote, APP_RELEASE_DATE_NOTE);

    assert.deepEqual(
      all.snapshots.map((snapshot) => snapshot.version),
      ['1.9.0', '2.0.0', '3.0.0'],
    );
    assert.equal(all.snapshots[0]?.support, 'historical');
    assert.equal(
      all.snapshots[0]?.implementations[0]?.presences[0],
      'not-detected-in-scope',
    );
    assert.equal(all.defaultFromKey, all.snapshots[0]?.key);
    assert.equal(all.defaultToKey, all.snapshots[2]?.key);

    const withUnresearched = buildVersionTimeline(
      availableView(insightsFixtureMetadataWithUnresearchedApp),
      'supported',
    );
    assert.ok(
      !withUnresearched.apps.some(
        (app) => app.packageName === 'com.example.notes',
      ),
      'an app with no scoped research is not given a fabricated timeline',
    );
  });

  it('classifies added, no-longer-documented, not-detected and coverage transitions', () => {
    const all = buildVersionTimeline(availableView(), 'all');
    const oldVersion = all.snapshots.find(
      (snapshot) => snapshot.version === '1.9.0',
    )!;
    const newVersion = all.snapshots.find(
      (snapshot) => snapshot.version === '3.0.0',
    )!;

    const forward = diffVersionSnapshots(oldVersion, newVersion);
    assert.equal(forward.counts.added, 2);
    assert.equal(forward.counts['presence-changed'], 1);
    assert.equal(forward.counts['now-not-detected-in-scope'], 0);
    const analytics = forward.entries.find(
      (entry) => entry.name === 'Example Analytics',
    )!;
    assert.deepEqual(analytics.transitions, ['presence-changed']);

    const backward = diffVersionSnapshots(newVersion, oldVersion);
    assert.equal(backward.counts['no-longer-observed'], 2);
    assert.equal(backward.counts['now-not-detected-in-scope'], 1);
    assert.deepEqual(
      backward.entries.find((entry) => entry.name === 'Example Analytics')
        ?.transitions,
      ['now-not-detected-in-scope'],
    );

    const unchanged = diffVersionSnapshots(newVersion, newVersion);
    assert.ok(unchanged.counts.unchanged > 0);
    assert.equal(unchanged.counts.added, 0);
  });

  it('keeps unknown presence and coverage changes explicit', () => {
    const base = {
      key: 'app\u0000version',
      appId: null,
      appName: 'App',
      packageName: 'com.example.app',
      version: '1.0.0',
      support: 'historical' as const,
      researchDates: [],
      latestResearchDate: null,
      appReleaseDate: null,
      acceptedFindings: 1,
      withheld: 0,
      researchState: 'observed' as const,
    };
    const before = {
      ...base,
      implementations: [
        {
          key: 'impl:one',
          implementationId: 'one',
          name: 'One',
          provider: null,
          category: 'analytics' as const,
          presences: ['documented'] as const,
          coverage: ['targeted'] as const,
          observations: 1,
        },
      ],
    };
    const after = {
      ...base,
      implementations: [
        {
          ...before.implementations[0]!,
          presences: ['unknown'] as const,
          coverage: ['partial'] as const,
        },
      ],
    };
    const diff = diffVersionSnapshots(before, after);
    assert.deepEqual(diff.entries[0]?.transitions, [
      'presence-unknown',
      'coverage-changed',
    ]);
    assert.equal(
      versionTransitionLabel('presence-unknown'),
      'Presence now unknown',
    );
    assert.match(
      versionTransitionDescription('no-longer-observed'),
      /not a confirmed removal/,
    );
  });
});

describe('Plan 16 category fingerprint', () => {
  it('counts categories with explicit observation axes and no score', () => {
    const supported = buildDashboardScope(availableView(), 'supported');
    const all = buildDashboardScope(availableView(), 'all');
    const fingerprint = buildCategoryFingerprint(supported);
    const allFingerprint = buildCategoryFingerprint(all);

    assert.deepEqual(
      fingerprint.slices.map((slice) => [slice.key, slice.observations]),
      [
        ['analytics', 1],
        ['diagnostics', 1],
        ['unknown', 1],
      ],
    );
    assert.equal(fingerprint.totalObservations, 3);
    assert.equal(fingerprint.maxObservationCount, 1);
    assert.deepEqual(fingerprint.axisTicks, [0, 1]);
    assert.equal(fingerprint.note, FINGERPRINT_NOTE);
    assert.match(fingerprint.note, /not a privacy or risk score/);

    const analytics = allFingerprint.slices.find(
      (slice) => slice.key === 'analytics',
    )!;
    assert.equal(analytics.observations, 2);
    assert.equal(analytics.distinctApps, 1);
    assert.equal(analytics.distinctImplementations, 1);
  });
});

describe('Plan 16 provider universe', () => {
  it('draws category to implementation to provider relationships, not flow', () => {
    const supported = buildDashboardScope(availableView(), 'supported');
    const universe = buildProviderUniverse(supported);

    assert.equal(universe.categoryCount, 2);
    assert.equal(universe.rows.length, 2);
    assert.equal(universe.providerCount, 2);
    assert.equal(universe.nodes.length, 6);
    assert.equal(universe.links.length, 4);
    assert.equal(universe.excludedUnresolvedObservations, 1);
    assert.equal(universe.note, RELATIONSHIP_NOT_FLOW_NOTE);
    assert.ok(universe.links.every((link) => /Not data flow/.test(link.label)));
    assert.ok(
      universe.rows.some(
        (row) =>
          row.categoryLabel === 'Analytics' &&
          row.implementationName === 'Example Analytics' &&
          row.provider === 'Example Provider',
      ),
    );
  });

  it('keeps unknown provider ownership separate and caps legibly', () => {
    const data = JSON.parse(JSON.stringify(validExport)) as {
      findings: {
        implementation: { provider: string | null } | null;
      }[];
    };
    const crash = data.findings.find(
      (finding) => finding.implementation?.provider === 'Other Provider',
    )!;
    crash.implementation!.provider = null;
    const universe = buildProviderUniverse(
      buildDashboardScope(
        availableView(insightsFixtureMetadata, data),
        'supported',
      ),
    );
    assert.ok(
      universe.nodes.some(
        (node) =>
          node.kind === 'provider' &&
          node.unknownProvider &&
          node.label === 'Provider unknown',
      ),
    );
    const capped = buildProviderUniverse(
      buildDashboardScope(availableView(), 'supported'),
      { maxImplementations: 1 },
    );
    assert.equal(capped.rows.length, 1);
    assert.equal(capped.omittedImplementations, 1);
  });
});

describe('Plan 16 discovery calendar', () => {
  it('groups accepted observations by recorded review date only', () => {
    const all = buildDashboardScope(availableView(), 'all');
    const calendar = buildResearchCalendar(all);
    assert.equal(calendar.months.length, 1);
    assert.equal(calendar.months[0]?.label, 'December 2026');
    assert.equal(calendar.months[0]?.days.length, 1);
    assert.equal(calendar.months[0]?.days[0]?.date, '2026-12-01');
    assert.equal(calendar.months[0]?.days[0]?.observations, 4);
    assert.equal(calendar.months[0]?.days[0]?.distinctApps, 1);
    assert.equal(calendar.totalObservations, 4);
    assert.equal(calendar.months[0]?.weeks[0]?.length, 7);
    assert.equal(
      calendar.months[0]?.weeks[0]?.[1]?.date,
      '2026-12-01',
      'December 1 2026 is a Tuesday in the Monday-first grid',
    );
    assert.match(calendar.dateBasisNote, /not app release dates/);
    assert.match(calendar.dateBasisNote, /traffic events/);
  });

  it('does not fabricate a calendar without accepted dates', () => {
    const data = JSON.parse(JSON.stringify(validExport)) as {
      findings: unknown[];
    };
    data.findings = [];
    const calendar = buildResearchCalendar(
      buildDashboardScope(availableView(insightsFixtureMetadata, data), 'all'),
    );
    assert.equal(calendar.months.length, 0);
    assert.equal(calendar.totalObservations, 0);
  });
});

describe('Plan 16 coverage simulator', () => {
  it('evaluates declared predicates against selected option values', () => {
    const view = availableView();
    const supported = buildDashboardScope(view, 'supported');
    const simulator = buildCoverageSimulator(
      view,
      supported,
      insightsFixturePatches,
    );
    assert.equal(simulator.controls.length, 1);
    assert.equal(simulator.controls[0]?.optionKey, 'network');
    assert.equal(simulator.controls[0]?.value, true);
    assert.equal(simulator.summary.total, 3);
    assert.equal(simulator.summary.addressed, 1);
    assert.equal(simulator.summary.partial, 0);
    assert.equal(simulator.summary.outside, 1);
    assert.equal(simulator.summary.unknown, 1);
    assert.equal(simulator.summary.supported.total, 3);

    const changed = summarizeSimulatorGroups(
      simulator.groups,
      simulator.registry,
      { [simulator.controls[0]!.patchKey]: { network: false } },
    );
    assert.equal(changed.addressed, 0);
    assert.equal(changed.partial, 1);
    assert.equal(changed.outside, 1);
    assert.equal(changed.unknown, 1);

    const withoutMetadata = buildCoverageSimulator(view, supported, []);
    assert.ok(withoutMetadata.unresolvedPatchReferences > 0);
    assert.equal(withoutMetadata.controls.length, 0);
    assert.equal(withoutMetadata.summary.addressed, 0);
  });

  it('subtotals supported and historical observations separately', () => {
    const view = availableView();
    const all = buildDashboardScope(view, 'all');
    const simulator = buildCoverageSimulator(view, all, insightsFixturePatches);
    assert.equal(simulator.summary.total, 4);
    assert.equal(simulator.summary.supported.total, 3);
    assert.equal(simulator.summary.historical.total, 1);
    assert.equal(simulator.summary.addressed, 2);
    assert.equal(simulator.summary.supported.addressed, 1);
    assert.equal(simulator.summary.historical.addressed, 1);
    assert.equal(simulator.bundleVersion, '1.4.2');
    assert.match(simulator.note, /not a traffic measurement/);
    assert.match(simulator.note, /no bypass guidance/);
  });

  it('keeps an old predicate unknown after its option is removed from metadata', () => {
    const patches = insightsFixturePatches.map((patch) => ({
      ...patch,
      options: patch.options.filter((option) => option.key !== 'network'),
    }));
    const metadata = {
      apps: insightsFixtureMetadata.apps,
      patches,
    };
    const view = availableView(metadata);
    const simulator = buildCoverageSimulator(
      view,
      buildDashboardScope(view, 'supported'),
      patches,
    );
    assert.equal(simulator.controls.length, 0);
    assert.deepEqual(
      simulator.warnings.map((warning) => warning.optionKey),
      ['network'],
    );
    assert.ok(simulator.summary.unknown >= 2);
    assert.equal(simulator.summary.addressed, 0);
  });

  it('does not invent simulation data without accepted observations', () => {
    const data = JSON.parse(JSON.stringify(validExport)) as {
      findings: unknown[];
    };
    data.findings = [];
    const view = availableView(insightsFixtureMetadata, data);
    const simulator = buildCoverageSimulator(
      view,
      buildDashboardScope(view, 'supported'),
      insightsFixturePatches,
    );
    assert.equal(simulator.groups.length, 0);
    assert.equal(simulator.summary.total, 0);
    assert.equal(simulator.controls.length, 0);
    assert.equal(SIMULATOR_NOTE, simulator.note);
  });
});

describe('Plan 16 shareable filter state', () => {
  it('accepts only values present in this build and drops malformed state', () => {
    const state = parseDashboardUrlState(
      '?scope=all&app=com.example.reader&category=analytics&party=forged&version=com.example.reader%7C3.0.0&coverage=targeted&evidence=runtime&mapp=com.example.reader&mcat=analytics&msort=name&compareA=impl-analytics&compareB=impl-crash',
      urlOptions,
    );
    assert.equal(state.scope, 'all');
    assert.equal(state.atlas.app, 'com.example.reader');
    assert.equal(state.atlas.category, 'analytics');
    assert.equal(state.atlas.party, 'all');
    assert.equal(state.atlas.version, 'com.example.reader|3.0.0');
    assert.equal(state.matrix.sort, 'name');
    assert.deepEqual(state.compare, {
      a: 'impl-analytics',
      b: 'impl-crash',
    });

    const invalid = parseDashboardUrlState(
      '?scope=stolen&app=%3Cscript%3E&category=forged&msort=drop&compareA=unknown&compareB=unknown&email=a%40b.test',
      urlOptions,
    );
    assert.equal(invalid.scope, 'supported');
    assert.equal(invalid.atlas.app, 'all');
    assert.equal(invalid.atlas.category, 'all');
    assert.equal(invalid.matrix.sort, 'observations');
    assert.equal(invalid.compare, null);

    const same = parseDashboardUrlState(
      '?compareA=impl-analytics&compareB=impl-analytics',
      urlOptions,
    );
    assert.equal(same.compare, null);
  });

  it('round-trips only validated non-default state and adds no personal data', () => {
    const state = {
      scope: 'all' as const,
      atlas: {
        category: 'analytics',
        party: 'all',
        app: 'com.example.reader',
        version: 'all',
        coverage: 'targeted',
        evidence: 'all',
      },
      matrix: {
        app: 'all',
        category: 'diagnostics',
        sort: 'implementations' as const,
      },
      compare: { a: 'impl-analytics', b: 'impl-crash' },
    };
    const search = toDashboardSearch(state);
    const parsed = parseDashboardUrlState(search, urlOptions);
    assert.deepEqual(parsed, state);
    assert.ok(!/email|user|session|token/i.test(search));

    assert.equal(toDashboardSearch(parseDashboardUrlState('', urlOptions)), '');
  });
});
