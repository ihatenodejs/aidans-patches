import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  buildInsightsCsv,
  buildInsightsJson,
  buildInsightsView,
  type InsightsAvailableView,
} from '../src/data/insights';
import {
  DASHBOARD_LIMITS,
  EMPTY_ATLAS_FILTERS,
  MISSING_OBSERVATION_LABEL,
  appXrayHref,
  atlasRowFields,
  buildAtlasGraph,
  buildCompareEntries,
  buildDashboardMatrix,
  buildDashboardScope,
  buildProviderTreemap,
  coverageBreakdownLabel,
  insightsAppHref,
  layoutTreemap,
  matchesAtlasFilters,
  presenceBreakdownLabel,
  presenceCountsLabel,
  presenceCountsText,
  prevalencePercent,
} from '../src/data/insights-dashboard';
import {
  insightsFixtureMetadata,
  insightsFixtureMetadataWithUnresearchedApp,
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

describe('Insights dashboard presentation model', () => {
  it('deduplicates findings and separates supported from historical scope', () => {
    const view = availableView();
    const supported = buildDashboardScope(view, 'supported');
    const all = buildDashboardScope(view, 'all');

    assert.equal(supported.findings.length, 3);
    assert.equal(supported.researchApps, 1);
    assert.equal(supported.catalogAppsInScope, 1);
    assert.equal(supported.catalogAppsWithoutResearch, 0);
    assert.ok(
      !supported.findings.some((finding) => finding.version === '1.9.0'),
    );
    assert.equal(all.findings.length, 4);
    assert.ok(all.findings.some((finding) => finding.version === '1.9.0'));

    const analytics = supported.implementations.find(
      (implementation) => implementation.id === 'impl-analytics',
    );
    assert.ok(analytics);
    assert.equal(
      analytics.observationCount,
      1,
      'the duplicate accepted record must not be counted twice',
    );
    assert.equal(analytics.distinctAppCount, 1);
    assert.equal(analytics.distinctVersionCount, 1);

    const allAnalytics = all.implementations.find(
      (implementation) => implementation.id === 'impl-analytics',
    );
    assert.ok(allAnalytics);
    assert.equal(allAnalytics.observationCount, 2);
    assert.equal(
      allAnalytics.distinctAppCount,
      1,
      'one app is one app even across versions',
    );

    assert.equal(supported.unknownImplementation?.observationCount, 1);
    assert.equal(supported.unknownImplementation?.distinctAppCount, 1);
    assert.equal(supported.filterOptions.evidence.length, 2);
    assert.deepEqual(
      supported.filterOptions.categories.map((option) => option.value),
      ['analytics', 'diagnostics', 'unknown'],
    );
    assert.deepEqual(
      all.filterOptions.evidence.map((option) => option.value),
      ['documented', 'static', 'runtime'],
    );
  });

  it('keeps presence, coverage and unknown states explicit', () => {
    const supported = buildDashboardScope(availableView(), 'supported');
    const all = buildDashboardScope(availableView(), 'all');

    assert.deepEqual(supported.presence, {
      documented: 0,
      'static-detected': 1,
      'runtime-observed': 1,
      'not-detected-in-scope': 0,
      unknown: 1,
    });
    assert.deepEqual(supported.coverage, {
      targeted: 1,
      partial: 1,
      notAddressed: 0,
      unknown: 1,
      total: 3,
    });
    assert.equal(all.presence['not-detected-in-scope'], 1);
    assert.equal(all.coverage.targeted, 2);

    assert.equal(
      presenceCountsText({
        documented: 0,
        'static-detected': 2,
        'runtime-observed': 1,
        'not-detected-in-scope': 0,
        unknown: 0,
      }),
      'S2 R1',
    );
    assert.equal(
      presenceCountsLabel({
        documented: 1,
        'static-detected': 0,
        'runtime-observed': 0,
        'not-detected-in-scope': 0,
        unknown: 0,
      }),
      'Documented 1',
    );
    assert.match(
      presenceBreakdownLabel(supported.presence),
      /Statically detected 1/,
    );
    assert.match(coverageBreakdownLabel(supported.coverage), /Not addressed 0/);
  });

  it('marks unresearched apps as missing research without inventing cells', () => {
    const view = availableView(insightsFixtureMetadataWithUnresearchedApp);
    const model = buildDashboardScope(view, 'supported');
    const notes = model.apps.find(
      (app) => app.packageName === 'com.example.notes',
    );
    assert.ok(notes);
    assert.equal(notes.hasResearch, false);
    assert.equal(notes.observationCount, 0);
    assert.equal(model.researchApps, 1);
    assert.equal(model.catalogAppsInScope, 2);
    assert.equal(model.catalogAppsWithResearch, 1);
    assert.equal(model.catalogAppsWithoutResearch, 1);

    const matrix = buildDashboardMatrix(model);
    assert.equal(matrix.rows.length, 2);
    const notesRow = matrix.rows.find(
      (row) => row.packageName === 'com.example.notes',
    );
    assert.ok(notesRow);
    assert.equal(notesRow.hasResearch, false);
    assert.equal(notesRow.implementationCount, 0);
    for (const column of matrix.columns) {
      assert.equal(
        notesRow.cells[column.key],
        null,
        `${column.key} must stay missing for an unresearched app`,
      );
    }
    assert.equal(
      matrix.rows.find((row) => row.packageName === 'com.example.reader')
        ?.cells['impl:impl-crash']?.label,
      'S1',
    );
    assert.match(MISSING_OBSERVATION_LABEL, /No accepted observation/);
  });

  it('counts an app once per provider even with multiple implementations', () => {
    const data = JSON.parse(JSON.stringify(validExport)) as {
      findings: {
        id: string;
        implementation: {
          id: string;
          name: string;
          provider: string | null;
          category: string;
          party: string;
        } | null;
      }[];
    };
    const extra = JSON.parse(
      JSON.stringify(data.findings[0]),
    ) as (typeof data.findings)[number];
    extra.id = 'obs-com-example-reader-3.0.0-004';
    assert.ok(extra.implementation);
    extra.implementation.id = 'impl-analytics-secondary';
    extra.implementation.name = 'Example Analytics Secondary';
    extra.implementation.provider = 'Example Provider';
    data.findings.push(extra);

    const model = buildDashboardScope(
      availableView(insightsFixtureMetadata, data),
      'supported',
    );
    const provider = model.providers.find(
      (entry) => entry.provider === 'Example Provider',
    );
    assert.ok(provider);
    assert.equal(provider.apps.length, 1);
    assert.equal(provider.observationCount, 2);
    assert.equal(provider.implementations.length, 2);
    const secondary = model.implementations.find(
      (entry) => entry.id === 'impl-analytics-secondary',
    );
    assert.ok(secondary);
    assert.equal(secondary.distinctAppCount, 1);
    assert.equal(secondary.observationCount, 1);
    const treemap = buildProviderTreemap(model.providers);
    assert.equal(
      treemap.tiles.find((tile) => tile.provider === 'Example Provider')?.apps,
      1,
    );
  });

  it('filters Atlas observations by every requested dimension together', () => {
    const model = buildDashboardScope(availableView(), 'all');
    const analytics = model.findings.find(
      (finding) => finding.implementation?.id === 'impl-analytics',
    );
    const unresolved = model.findings.find(
      (finding) => finding.implementation === null,
    );
    assert.ok(analytics);
    assert.ok(unresolved);
    const analyticsFields = atlasRowFields(analytics);
    const unresolvedFields = atlasRowFields(unresolved);

    assert.equal(
      matchesAtlasFilters(analyticsFields, EMPTY_ATLAS_FILTERS),
      true,
    );
    assert.equal(
      matchesAtlasFilters(analyticsFields, {
        ...EMPTY_ATLAS_FILTERS,
        category: 'analytics',
      }),
      true,
    );
    assert.equal(
      matchesAtlasFilters(analyticsFields, {
        ...EMPTY_ATLAS_FILTERS,
        category: 'diagnostics',
      }),
      false,
    );
    assert.equal(
      matchesAtlasFilters(unresolvedFields, {
        ...EMPTY_ATLAS_FILTERS,
        category: 'unknown',
        party: 'unknown',
        coverage: 'partial',
        evidence: 'static',
      }),
      true,
    );
    assert.equal(
      matchesAtlasFilters(unresolvedFields, {
        ...EMPTY_ATLAS_FILTERS,
        category: 'analytics',
        coverage: 'partial',
      }),
      false,
      'category and coverage must match the same finding, not independent sets',
    );
    assert.equal(
      matchesAtlasFilters(analyticsFields, {
        ...EMPTY_ATLAS_FILTERS,
        app: 'com.example.reader',
        version: 'com.example.reader|3.0.0',
        coverage: 'targeted',
        evidence: 'runtime',
      }),
      true,
    );
  });

  it('caps the Atlas diagram and matrix without hiding the caveat', () => {
    const model = buildDashboardScope(availableView(), 'supported');
    const graph = buildAtlasGraph(model.relationships, {
      maxApps: 1,
      maxImplementations: 1,
    });
    assert.equal(graph.nodes.filter((node) => node.kind === 'app').length, 1);
    assert.equal(
      graph.nodes.filter((node) => node.kind === 'implementation').length,
      1,
    );
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.omittedImplementations, 2);
    assert.equal(graph.omittedRelationships, 2);
    assert.match(graph.edges[0]?.label ?? '', /evidence/);

    const matrix = buildDashboardMatrix(model, {
      maxApps: 1,
      maxImplementations: 1,
    });
    assert.equal(matrix.rows.length, 1);
    assert.equal(
      matrix.columns.length,
      2,
      'unknown implementation stays visible',
    );
    assert.equal(matrix.omittedApps, 0);
    assert.equal(matrix.omittedImplementations, 1);
    assert.equal(
      matrix.columns.at(-1)?.unknown,
      true,
      'the unresolved bucket is never silently dropped',
    );
    assert.deepEqual(
      matrix.columns.map((column) => column.key),
      ['impl:impl-analytics', 'unknown'],
    );
  });

  it('sizes prevalence by distinct apps and treemaps by provider-owned apps', () => {
    const model = buildDashboardScope(availableView(), 'all');
    assert.equal(model.researchApps, 1);
    assert.equal(prevalencePercent(1, 1), 100);
    assert.equal(prevalencePercent(0, 0), 0);
    assert.equal(prevalencePercent(5, 4), 100);

    const treemap = buildProviderTreemap(model.providers);
    assert.equal(treemap.tiles.length, 3);
    assert.equal(treemap.omittedProviders, 0);
    assert.ok(treemap.tiles.some((tile) => tile.provider === null));
    for (const tile of treemap.tiles) {
      assert.equal(tile.apps, 1);
      assert.ok(tile.width > 0 && tile.height > 0);
    }

    const tiles = layoutTreemap(
      [
        { key: 'a', value: 3 },
        { key: 'b', value: 1 },
      ],
      100,
      100,
    );
    assert.equal(tiles.length, 2);
    assert.equal(
      tiles.reduce((area, tile) => area + tile.width * tile.height, 0),
      10000,
    );
    assert.deepEqual(
      layoutTreemap(
        [
          { key: 'b', value: 1 },
          { key: 'a', value: 3 },
        ],
        100,
        100,
      ),
      tiles,
    );
  });

  it('builds compare entries and links from the same scoped view', () => {
    const all = buildDashboardScope(availableView(), 'all');
    const entries = buildCompareEntries(all);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.name, 'Example Analytics');
    assert.equal(entries[0]?.distinctApps, 1);
    assert.equal(entries[0]?.observations, 2);
    assert.match(entries[0]?.presenceText ?? '', /Not detected in scope 1/);
    assert.equal(all.researchApps, 1);

    assert.equal(
      appXrayHref('example-reader'),
      '/apps/example-reader#app-xray',
    );
    assert.equal(appXrayHref(null), null);
    assert.equal(
      appXrayHref('../example reader'),
      '/apps/..%2Fexample%20reader#app-xray',
    );
    assert.equal(
      insightsAppHref('com.example.reader'),
      '/insights?app=com.example.reader',
    );
    assert.equal(
      insightsAppHref('com.example.a b&c'),
      '/insights?app=com.example.a%20b%26c',
    );
  });

  it('keeps downloads on the plan 13 builders and excludes withheld or absent data', () => {
    const view = availableView();
    const json = buildInsightsJson(view);
    const csv = buildInsightsCsv(view);
    assert.ok(json && csv);
    const payload = JSON.parse(json) as {
      findings: { findingId: string }[];
      scope: { missingResearch: boolean };
    };
    assert.deepEqual(
      payload.findings.map((finding) => finding.findingId).sort(),
      [
        'obs-com-example-reader-1.9.0-001',
        'obs-com-example-reader-3.0.0-000',
        'obs-com-example-reader-3.0.0-002',
        'obs-com-example-reader-3.0.0-003',
      ],
    );
    assert.ok(!json.includes('obs-com-example-reader-3.0.0-unauth'));
    assert.ok(!json.includes('obs-com-example-reader-3.0.0-redact'));
    assert.equal(csv.split('\n').filter(Boolean).length, 5);
    assert.equal(buildInsightsJson(availableView()), json);
  });

  it('falls back to explicit empty and unavailable states', () => {
    const data = JSON.parse(JSON.stringify(validExport)) as {
      findings: unknown[];
    };
    data.findings = [];
    const emptyView = availableView(insightsFixtureMetadata, data);
    assert.equal(emptyView.isEmpty, true);
    const empty = buildDashboardScope(emptyView, 'supported');
    assert.equal(empty.findings.length, 0);
    assert.equal(empty.implementations.length, 0);
    assert.equal(empty.unknownImplementation, null);
    assert.equal(empty.catalogAppsInScope, 1);
    assert.equal(empty.catalogAppsWithoutResearch, 1);
    assert.equal(buildDashboardMatrix(empty).columns.length, 0);
    assert.equal(buildAtlasGraph(empty.relationships).nodes.length, 0);
    assert.equal(buildCompareEntries(empty).length, 0);
    assert.equal(buildProviderTreemap(empty.providers).tiles.length, 0);
    assert.ok(buildInsightsJson(emptyView));
    assert.ok(buildInsightsCsv(emptyView));

    const unavailable = buildInsightsView(null, insightsFixtureMetadata);
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(buildInsightsJson(unavailable), null);
    assert.equal(buildInsightsCsv(unavailable), null);
  });

  it('exports dashboard legibility limits', () => {
    assert.ok(DASHBOARD_LIMITS.atlasApps > 0);
    assert.ok(DASHBOARD_LIMITS.matrixApps >= DASHBOARD_LIMITS.atlasApps);
    assert.ok(DASHBOARD_LIMITS.prevalence > 0);
  });
});

describe('Insights dashboard rendered fixture output', () => {
  const cacheRoot = path.join(siteRoot, 'node_modules/.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const root = mkdtempSync(path.join(cacheRoot, 'insights-dashboard-'));
  const outDir = mkdtempSync(path.join(tmpdir(), 'insights-dashboard-dist-'));
  const pages = path.join(root, 'src/pages');

  function page(body: string, frontmatter: string): string {
    return `---
import InsightsDashboard from ${JSON.stringify(path.join(siteRoot, 'src/components/InsightsDashboard.astro'))};
import { buildInsightsView } from ${JSON.stringify(path.join(siteRoot, 'src/data/insights.ts'))};
import { insightsFixtureMetadata, insightsFixtureMetadataWithUnresearchedApp } from ${JSON.stringify(path.join(siteRoot, 'test/fixtures/insights-metadata.ts'))};
import exportData from ${JSON.stringify(fixtureExportPath)};
${frontmatter}
---
<html lang="en">
  <head><title>Insights fixture</title></head>
  <body>${body}</body>
</html>
`;
  }

  before(() => {
    mkdirSync(pages, { recursive: true });
    const dashboard =
      '<InsightsDashboard view={view} patches={insightsFixtureMetadata.patches} />';
    writeFileSync(
      path.join(pages, 'index.astro'),
      page(
        dashboard,
        'const view = buildInsightsView(exportData, insightsFixtureMetadata);',
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'missing.astro'),
      page(
        dashboard,
        'const view = buildInsightsView(exportData, insightsFixtureMetadataWithUnresearchedApp);',
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'unavailable.astro'),
      page(
        dashboard,
        'const view = buildInsightsView(null, insightsFixtureMetadata);',
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'not-published.astro'),
      page(dashboard, 'const view = null;'),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'escaped.astro'),
      page(
        dashboard,
        `const escaped = JSON.parse(JSON.stringify(exportData));
escaped.findings[0].implementation.name = '<script>alert("impl")<\\/script>';
escaped.findings[0].evidence.citations[0].label = '<img src=x onerror="alert(1)"> source';
const view = buildInsightsView(escaped, insightsFixtureMetadata);`,
      ),
      'utf8',
    );
    execSync(
      `bunx astro build --root ${JSON.stringify(root)} --outDir ${JSON.stringify(outDir)}`,
      { cwd: siteRoot, stdio: 'pipe' },
    );
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  function html(name: string): string {
    return readFileSync(
      path.join(outDir, name === 'index' ? 'index.html' : `${name}/index.html`),
      'utf8',
    );
  }

  it('renders every dashboard section, fallback table and safe link', () => {
    const output = html('index');
    for (const heading of [
      'Beneath the Surface',
      'Tracking Atlas',
      'Version timeline and diff',
      'Privacy Matrix',
      'Category fingerprint',
      'Implementation prevalence',
      'Provider ecosystem',
      'Provider universe',
      'Discovery calendar',
      'Compare implementations',
      'Original vs patched coverage simulator',
      'Implementation summaries',
    ])
      assert.ok(output.includes(heading), `missing ${heading}`);

    assert.ok(output.includes('data-insights-controls'));
    assert.match(
      output,
      /hidden[^>]*data-insights-controls|data-insights-controls[^>]*hidden/,
    );
    assert.ok(output.includes('Observation scope'));
    assert.ok(output.includes('All researched versions'));
    assert.ok(output.includes('Filter Atlas observations'));
    assert.ok(output.includes('Narrow the matrix'));
    assert.ok(output.includes('role="status"'));
    assert.ok(output.includes('aria-live="polite"'));
    assert.ok(output.includes('Tracking Atlas observations'));
    assert.ok(output.includes('Privacy Matrix table'));
    assert.ok(output.includes('Implementation comparison table'));
    assert.match(
      output,
      /data-matrix-column[^>]*data-column-category="analytics"/,
    );
    assert.match(
      output,
      /data-matrix-cell[^>]*data-column-category="diagnostics"/,
    );
    assert.ok(output.includes('data-matrix-mobile'));
    assert.match(output, /data-insights-scope-panel="supported"/);
    assert.match(
      output,
      /data-insights-scope-panel="all"[^>]*hidden|hidden[^>]*data-insights-scope-panel="all"/,
    );
    assert.ok(output.includes('Legend'));
    assert.ok(output.includes('Not detected in scope'));
    assert.ok(
      output.includes('not evidence that the implementation is absent'),
    );

    assert.ok(output.includes('href="/apps/example-reader#app-xray"'));
    assert.ok(output.includes('href="/insights.json"'));
    assert.ok(output.includes('href="/insights.csv"'));
    assert.ok(output.includes('data-insights-compare-data'));
    assert.match(
      output,
      /Comparing\s+Example Analytics\s+and\s+Example Crash Reporter/,
    );
    assert.ok(output.includes('Unknown implementation'));
    assert.ok(output.includes('Provider unknown'));

    assert.ok(output.includes('data-version-diff-data'));
    assert.ok(output.includes('data-version-from'));
    assert.ok(output.includes('data-version-to'));
    assert.ok(output.includes('data-version-diff-body'));
    assert.ok(output.includes('App release date: not recorded'));
    assert.ok(output.includes('No longer documented'));
    assert.ok(output.includes('confirmed removal'));
    assert.ok(output.includes('Category fingerprint'));
    assert.ok(output.includes('not a privacy or risk score'));
    assert.ok(output.includes('Provider universe'));
    assert.ok(output.includes('not data flow'));
    assert.ok(output.includes('Discovery calendar'));
    assert.ok(output.includes('not app release dates'));
    assert.ok(output.includes('data-simulator-data'));
    assert.ok(output.includes('data-sim-option'));
    assert.ok(output.includes('data-sim-summary="addressed"'));
    assert.ok(output.includes('Original vs patched coverage simulator'));
    assert.ok(output.includes('not a traffic measurement'));
    assert.ok(output.includes('no bypass guidance'));
    assert.ok(output.includes('Copy shareable link'));
    assert.ok(output.includes('data-insights-share'));
    assert.ok(output.includes('data-sim-group-state="addressed"'));
    for (const label of [
      'Version diff table',
      'Category fingerprint counts',
      'Provider relationship table',
      'Recorded research dates',
      'Coverage simulator groups',
    ])
      assert.ok(output.includes(label), `missing region ${label}`);
    assert.ok(output.includes('<caption'));
    assert.match(output, /<table[^>]*>/);
    assert.ok(output.includes('data-insights-share-status'));
  });

  it('renders missing research as a distinct state, not a zero', () => {
    const output = html('missing');
    assert.ok(output.includes('Example Notes'));
    assert.ok(output.includes('No accepted research'));
    assert.ok(
      output.includes(
        'No accepted observation in scope; not evidence of absence.',
      ),
    );
    assert.ok(output.includes('Shown observation total'));
  });

  it('escapes external text and emits validated evidence links', () => {
    const output = html('escaped');
    assert.ok(
      output.includes('&lt;script&gt;alert(&quot;impl&quot;)&lt;/script&gt;'),
    );
    assert.ok(!output.includes('<script>alert("impl")</script>'));
    assert.ok(
      output.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; source'),
    );
    assert.ok(!output.includes('<img src=x onerror="alert(1)">'));
    assert.ok(
      output.includes(
        'href="https://github.com/ihatenodejs/aidans-patches/blob/main/insights/README.md"',
      ),
    );
    assert.ok(output.includes('rel="noopener noreferrer"'));
    assert.ok(output.includes('opens in a new tab'));
    assert.ok(!output.includes('javascript:'));
  });

  it('renders the unavailable and not-published states without observations', () => {
    const unavailable = html('unavailable');
    assert.ok(unavailable.includes('Research unavailable'));
    assert.ok(unavailable.includes('Failure code: invalid-document'));
    assert.ok(!unavailable.includes('Example Analytics'));
    assert.ok(!unavailable.includes('Download JSON'));
    assert.ok(!unavailable.includes('Privacy Matrix'));
    assert.ok(!unavailable.includes('Version timeline and diff'));
    assert.ok(!unavailable.includes('Original vs patched coverage simulator'));

    const notPublished = html('not-published');
    assert.ok(notPublished.includes('Public research is not published'));
    assert.ok(notPublished.includes('not evidence that any app is free'));
    assert.ok(!notPublished.includes('Example Analytics'));
    assert.ok(!notPublished.includes('Download JSON'));
    assert.ok(!notPublished.includes('Privacy Matrix'));
    assert.ok(!notPublished.includes('Version timeline and diff'));
    assert.ok(!notPublished.includes('Original vs patched coverage simulator'));
  });
});
