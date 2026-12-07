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
  buildInsightsView,
  insightsVersionKey,
  type InsightsAppView,
  type InsightsAvailableView,
  type InsightsVariantView,
  type InsightsVersionView,
} from '../src/data/insights';
import {
  buildXrayFindings,
  countCategories,
  declaredCodesLabel,
  evaluateXrayOption,
  fingerprintSegments,
  optionMatchLabel,
  optionSummaryLabel,
  researchStateLabel,
  targetSupportLabel,
  versionCodeLabel,
  versionCodeMatchLabel,
} from '../src/data/app-xray';
import { loadPublicInsightsView } from '../src/data/insights-public';
import { insightsFixtureMetadata } from './fixtures/insights-metadata';

const siteRoot = path.resolve(import.meta.dirname, '..');
const fixtureExportPath = path.join(
  siteRoot,
  'test/fixtures/insights-export.valid.json',
);
const validExport: unknown = JSON.parse(
  readFileSync(fixtureExportPath, 'utf8'),
);

function availableView(
  data: unknown = validExport,
  options: Parameters<typeof buildInsightsView>[2] = {},
): InsightsAvailableView {
  const view = buildInsightsView(data, insightsFixtureMetadata, options);
  assert.equal(view.status, 'available');
  return view as InsightsAvailableView;
}

function readerApp(view: InsightsAvailableView): InsightsAppView {
  const app = view.apps.find(
    (entry) => entry.packageName === 'com.example.reader',
  );
  assert.ok(app);
  return app;
}

function version(app: InsightsAppView, value: string): InsightsVersionView {
  const entry = app.versions.find((candidate) => candidate.version === value);
  assert.ok(entry, `missing version ${value}`);
  return entry;
}

function variant(
  entry: InsightsVersionView,
  value: string | null,
): InsightsVariantView {
  const found = entry.variants.find((candidate) => candidate.variant === value);
  assert.ok(found, `missing variant ${String(value)}`);
  return found;
}

describe('App X-Ray presentation model', () => {
  it('keeps supported, historical and missing targets distinct and labelled', () => {
    const app = readerApp(availableView());
    assert.equal(app.selectedVersion, '3.0.0');
    assert.equal(
      targetSupportLabel(version(app, '3.0.0').support),
      'Supported target',
    );
    assert.equal(
      targetSupportLabel(version(app, '1.9.0').support),
      'Historical target',
    );
    assert.equal(
      researchStateLabel(version(app, '3.0.0').researchState),
      'Partial observations',
    );
    assert.equal(
      researchStateLabel(version(app, '1.9.0').researchState),
      'Observations available',
    );
    assert.equal(
      researchStateLabel(version(app, '2.0.0').researchState),
      'No accepted observations',
    );
    assert.equal(version(app, '1.9.0').denominators?.acceptedFindings, 1);
    assert.equal(version(app, '2.0.0').denominators, null);
    assert.equal(
      targetSupportLabel(version(app, '2.0.0').support),
      'Supported target',
    );
  });

  it('selects an exact variant without combining version codes', () => {
    const defaultApp = readerApp(availableView());
    const current = version(defaultApp, '3.0.0');
    assert.equal(defaultApp.selectedVariant, 'base');
    assert.equal(defaultApp.selectedVersionCode, 300);
    assert.deepEqual(
      defaultApp.findings.map((finding) => finding.id),
      ['obs-com-example-reader-3.0.0-000', 'obs-com-example-reader-3.0.0-002'],
    );
    assert.equal(
      declaredCodesLabel(current.declaredVersionCodes),
      'Declared: arm64 301 · base 300',
    );
    assert.equal(versionCodeLabel(300), 'Version code 300');
    assert.equal(versionCodeMatchLabel(true), 'matches declared target code');

    const arm64App = readerApp(
      availableView(validExport, {
        selection: {
          variants: {
            [insightsVersionKey('com.example.reader', '3.0.0')]: 'arm64',
          },
        },
      }),
    );
    assert.equal(arm64App.selectedVariant, 'arm64');
    assert.equal(arm64App.selectedVersionCode, 301);
    assert.deepEqual(
      arm64App.findings.map((finding) => finding.id),
      ['obs-com-example-reader-3.0.0-003'],
    );
    assert.equal(variant(current, 'arm64').findings[0]?.versionCode, 301);
  });

  it('shows unknown implementations as unknown instead of inventing a category', () => {
    const base = variant(version(readerApp(availableView()), '3.0.0'), 'base');
    const slices = countCategories(base.findings);
    assert.deepEqual(
      slices.map((slice) => [slice.key, slice.count]),
      [
        ['analytics', 1],
        ['unknown', 1],
      ],
    );
    const model = buildXrayFindings(
      base.findings,
      {
        appId: 'example-reader',
        packageName: 'com.example.reader',
        patches: insightsFixtureMetadata.patches,
      },
      'unknown-test',
    );
    const unknown = model.rows.find(
      (row) => row.finding.id === 'obs-com-example-reader-3.0.0-002',
    );
    assert.ok(unknown);
    assert.equal(unknown.implementation, 'Unknown implementation');
    assert.equal(unknown.provider, 'Provider unknown');
    assert.equal(unknown.category, 'Unknown');
    assert.equal(unknown.party, 'Party unknown');
    assert.equal(unknown.presence, 'Unknown');
    assert.equal(unknown.coverage, 'Partial');
    assert.equal(
      variant(version(readerApp(availableView()), '3.0.0'), 'arm64').findings[0]
        ?.coverage.status,
      'unknown',
    );
    assert.equal(unknown.evidenceScope, 'Static artifact');
    assert.equal(unknown.citations.length, 1);
  });

  it('fingerprint segments are equal-sized regardless of counts', () => {
    const segments = fingerprintSegments([
      { key: 'analytics', label: 'Analytics', count: 9, color: '#111111' },
      { key: 'diagnostics', label: 'Diagnostics', count: 1, color: '#222222' },
      {
        key: 'unknown',
        label: 'Unknown implementation',
        count: 4,
        color: '#333333',
      },
    ]);
    assert.equal(segments.length, 3);
    assert.equal(new Set(segments.map((segment) => segment.dash)).size, 1);
    assert.equal(segments[0]?.offset, 0);
    assert.ok((segments[1]?.offset ?? 0) < 0);
  });

  it('simulates declared option toggles without changing coverage counts', () => {
    const base = variant(version(readerApp(availableView()), '3.0.0'), 'base');
    const model = buildXrayFindings(
      base.findings,
      {
        appId: 'example-reader',
        packageName: 'com.example.reader',
        patches: insightsFixtureMetadata.patches,
      },
      'options-test',
    );
    assert.equal(model.controls.length, 1);
    assert.equal(
      model.controls[0]?.label,
      'Disable analytics: Allow network reporting',
    );
    assert.equal(model.controls[0]?.control, 'boolean');
    assert.equal(model.controls[0]?.value, true);
    assert.equal(
      optionSummaryLabel(model.matchSummary),
      '1 matching · 1 differing · 0 unknown',
    );
    assert.equal(
      model.rows.find(
        (row) => row.finding.id === 'obs-com-example-reader-3.0.0-000',
      )?.matchLabel,
      optionMatchLabel('match'),
    );
    assert.equal(
      model.rows.find(
        (row) => row.finding.id === 'obs-com-example-reader-3.0.0-002',
      )?.matchLabel,
      optionMatchLabel('mismatch'),
    );

    const patch = model.registry['patch:disable-analytics'];
    assert.ok(patch);
    const defaults = evaluateXrayOption({ network: true }, patch, {});
    const toggled = evaluateXrayOption({ network: true }, patch, {
      'Disable analytics': { network: false },
    });
    assert.equal(defaults, true);
    assert.equal(toggled, false);
    assert.equal(evaluateXrayOption({ network: 'yes' }, patch, {}), 'unknown');

    const historical = variant(
      version(readerApp(availableView()), '1.9.0'),
      null,
    );
    const historicalModel = buildXrayFindings(
      historical.findings,
      {
        appId: 'example-reader',
        packageName: 'com.example.reader',
        patches: insightsFixtureMetadata.patches,
      },
      'historical-test',
    );
    assert.equal(historicalModel.controls.length, 0);
    assert.equal(historicalModel.rows[0]?.predicate, null);
    assert.equal(historicalModel.rows[0]?.matchLabel, 'No option predicate');

    const mixed = JSON.parse(JSON.stringify(validExport)) as {
      findings: Array<{
        id: string;
        coverage: { patch: { optionPredicate: Record<string, unknown> } };
      }>;
    };
    const second = mixed.findings.find(
      (finding) => finding.id === 'obs-com-example-reader-3.0.0-002',
    );
    assert.ok(second);
    second.coverage.patch.optionPredicate = { mode: 'strict' };
    const mixedView = availableView(mixed);
    const mixedBase = variant(version(readerApp(mixedView), '3.0.0'), 'base');
    const mixedModel = buildXrayFindings(
      mixedBase.findings,
      {
        appId: 'example-reader',
        packageName: 'com.example.reader',
        patches: insightsFixtureMetadata.patches,
      },
      'mixed-test',
    );
    assert.deepEqual(
      mixedModel.controls.map((control) => control.optionKey),
      ['mode', 'network'],
    );
    const mixedPatch = mixedModel.registry['patch:disable-analytics'];
    assert.ok(mixedPatch);
    assert.equal(evaluateXrayOption({ mode: 'strict' }, mixedPatch, {}), false);
    assert.equal(
      evaluateXrayOption({ mode: 'strict' }, mixedPatch, {
        'Disable analytics': { mode: 'strict' },
      }),
      true,
    );
  });

  it('loads only a present, valid export and fails closed otherwise', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'app-xray-loader-'));
    try {
      const missing = path.join(dir, 'missing.json');
      assert.equal(
        loadPublicInsightsView(insightsFixtureMetadata, missing),
        null,
      );

      const malformed = path.join(dir, 'malformed.json');
      writeFileSync(malformed, '{"schemaVersion": 1', 'utf8');
      const invalid = loadPublicInsightsView(
        insightsFixtureMetadata,
        malformed,
      );
      assert.equal(invalid?.status, 'unavailable');
      if (invalid?.status === 'unavailable') {
        assert.equal(invalid.code, 'invalid-document');
      }

      const valid = path.join(dir, 'valid.json');
      writeFileSync(valid, JSON.stringify(validExport), 'utf8');
      const loaded = loadPublicInsightsView(insightsFixtureMetadata, valid);
      assert.equal(loaded?.status, 'available');
      if (loaded?.status === 'available') {
        assert.equal(loaded.apps.length, 1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('App X-Ray rendered fixture output', () => {
  const cacheRoot = path.join(siteRoot, 'node_modules/.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const root = mkdtempSync(path.join(cacheRoot, 'app-xray-'));
  const outDir = mkdtempSync(path.join(tmpdir(), 'app-xray-dist-'));
  const pages = path.join(root, 'src/pages');

  function page(body: string, frontmatter: string): string {
    return `---
import AppXray from ${JSON.stringify(path.join(siteRoot, 'src/components/AppXray.astro'))};
import { buildInsightsView } from ${JSON.stringify(path.join(siteRoot, 'src/data/insights.ts'))};
import { insightsFixtureMetadata } from ${JSON.stringify(path.join(siteRoot, 'test/fixtures/insights-metadata.ts'))};
import exportData from ${JSON.stringify(fixtureExportPath)};
${frontmatter}
const app = insightsFixtureMetadata.apps[0];
---
<html lang="en">
  <head><title>X-Ray fixture</title></head>
  <body>${body}</body>
</html>
`;
  }

  before(() => {
    mkdirSync(pages, { recursive: true });
    const xray =
      '<AppXray app={app} patches={insightsFixtureMetadata.patches} view={view} />';
    writeFileSync(
      path.join(pages, 'index.astro'),
      page(
        xray,
        'const view = buildInsightsView(exportData, insightsFixtureMetadata);',
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'unavailable.astro'),
      page(
        xray,
        'const view = buildInsightsView(null, insightsFixtureMetadata);',
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'not-published.astro'),
      page(xray, 'const view = null;'),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'codes.astro'),
      page(
        xray,
        `const withCode = JSON.parse(JSON.stringify(exportData));
const extra = JSON.parse(JSON.stringify(withCode.findings[1]));
extra.id = 'obs-com-example-reader-3.0.0-004';
extra.versionCode = 302;
withCode.findings.push(extra);
const view = buildInsightsView(withCode, insightsFixtureMetadata);`,
      ),
      'utf8',
    );
    writeFileSync(
      path.join(pages, 'escaped.astro'),
      page(
        xray,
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

  it('renders labelled version, variant, code and option controls', () => {
    const output = html('index');

    assert.match(
      output,
      /<label[^>]*for="app-xray-version"[^>]*>\s*Research target version/,
    );
    assert.ok(output.includes('3.0.0 — Supported target'));
    assert.ok(output.includes('2.0.0 — Supported target'));
    assert.ok(output.includes('1.9.0 — Historical target'));
    assert.match(
      output,
      /<label[^>]*for="app-xray-variant-\d+"[^>]*>\s*Artifact variant/,
    );
    assert.match(
      output,
      /<label[^>]*for="app-xray-[^"]*patch-disable-analytics-network"[^>]*>\s*Disable analytics: Allow network reporting/,
    );
    assert.match(
      output,
      /type="checkbox" id="app-xray-[^"]*patch-disable-analytics-network"[^>]*checked/,
    );
    assert.match(
      output,
      /<caption[^>]*class="sr-only"[^>]*>\s*Accepted observations for/,
    );
    assert.match(
      output,
      /role="img"[\s\S]*?<title id="app-xray-[^"]*-fingerprint-title">/,
    );
    assert.match(
      output,
      /Segments are equal-sized by category and are not a privacy score\./,
    );
    assert.match(output, /role="status"\s+aria-live="polite"/);
    assert.ok(output.includes('<select'), 'native version/variant controls');
    assert.ok(output.includes('type="checkbox"'), 'native option toggle');
    assert.match(output, /<details[^>]*>[\s\S]*?<summary[^>]*>/);
    assert.ok(output.includes('Historical target'));
    assert.ok(output.includes('Counts cover only accepted observations'));
  });

  it('separates artifact version codes and warns about a non-matching code', () => {
    const output = html('codes');
    assert.match(
      output,
      /<label[^>]*for="app-xray-artifact-\d+-\d+"[^>]*>\s*Version code/,
    );
    assert.ok(
      output.includes('Version code 302 (does not match declared target code)'),
    );
    assert.ok(output.includes('does not match declared target code'));
    assert.ok(
      output.includes('They are not combined with the declared build.'),
    );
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
  });

  it('renders honest unavailable and not-published states without observations', () => {
    const unavailable = html('unavailable');
    assert.ok(unavailable.includes('Research unavailable'));
    assert.ok(unavailable.includes('Failure code: invalid-document'));
    assert.ok(!unavailable.includes('Category fingerprint'));
    assert.ok(!unavailable.includes('Example Analytics'));

    const notPublished = html('not-published');
    assert.ok(notPublished.includes('Research not published'));
    assert.ok(!notPublished.includes('Example Analytics'));
    assert.ok(!notPublished.includes('Category fingerprint'));
    assert.ok(
      notPublished.includes('not evidence of absence') ||
        notPublished.includes('absence claims'),
    );
  });
});
