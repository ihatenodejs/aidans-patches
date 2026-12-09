import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInsightsCsv,
  buildInsightsDownloads,
  buildInsightsJson,
  buildInsightsView,
  insightsVersionKey,
  isSafePublicUrl,
  validatePublicResearchExport,
  type InsightsAppView,
  type InsightsAvailableView,
  type InsightsVersionView,
} from '../src/data/insights';
import { insightsFixtureMetadata } from './fixtures/insights-metadata';

interface MutableReview {
  status: string;
  authenticated?: boolean;
  independent: boolean;
  reviewerId: string | null;
  reviewedDatasetCommit: string | null;
  decidedAt: string | null;
  attestationSha256: string | null;
}

interface MutableCitation {
  id: string;
  kind: string;
  url: string;
  label: string;
}

interface MutableFinding {
  id: string;
  packageName: string;
  version: string;
  versionCode: number | null;
  variant: string | null;
  implementation: {
    id: string;
    name: string;
    provider: string | null;
    category: string;
    party: string;
  } | null;
  presence: string;
  evidence: { scope: string; citations: MutableCitation[] };
  coverage: {
    patch: {
      patchId: string | null;
      name: string;
      optionPredicate: Record<string, unknown> | null;
    } | null;
    status: string;
    targetedCategories: string[];
    verification: string;
  };
  review: MutableReview;
  redaction: { status: string; manifestSha256: string | null };
  [extra: string]: unknown;
}

interface MutableExport {
  schemaVersion: number;
  kind: string;
  dataset: {
    revision: { commit: string; digest: string };
    digests: {
      observations: string;
      coverage: string;
      registry: string;
      manifest: string;
    };
  };
  bundle: {
    version: string;
    digest: string;
    channel: string;
    published: boolean;
    verified: boolean;
  };
  methodology: { url: string; version: string };
  redaction: { status: string; manifestSha256: string; policyVersion: string };
  findings: MutableFinding[];
}

interface DownloadPayload {
  schemaVersion: number;
  kind: string;
  dataset: { revision: { commit: string } };
  bundle: { version: string; digest: string; channel: string };
  methodology: { url: string };
  scope: { findings: number; missingResearch: boolean };
  findings: Array<{
    review: { status: string };
    redaction: { status: string };
  }>;
}

const validExport: unknown = JSON.parse(
  readFileSync(
    new URL('./fixtures/insights-export.valid.json', import.meta.url),
    'utf8',
  ),
);

function fixture(): MutableExport {
  // The fixture shape is fixed and the contract under test validates it.
  return JSON.parse(JSON.stringify(validExport)) as MutableExport;
}

function availableView(
  exportData: unknown,
  options: Parameters<typeof buildInsightsView>[2] = {},
): InsightsAvailableView {
  const view = buildInsightsView(exportData, insightsFixtureMetadata, options);
  assert.equal(view.status, 'available');
  return view as InsightsAvailableView;
}

function appView(view: InsightsAvailableView): InsightsAppView {
  const app = view.apps.find(
    (entry) => entry.packageName === 'com.example.reader',
  );
  assert.ok(app);
  return app;
}

function versionView(
  app: InsightsAppView,
  version: string,
): InsightsVersionView {
  const entry = app.versions.find((candidate) => candidate.version === version);
  assert.ok(entry, `missing version ${version}`);
  return entry;
}

function allFindingIds(view: InsightsAvailableView): string[] {
  return view.apps.flatMap((app) =>
    app.versions.flatMap((version) =>
      version.variants.flatMap((variant) =>
        variant.artifacts.flatMap((artifact) =>
          artifact.findings.map((finding) => finding.id),
        ),
      ),
    ),
  );
}

function setReview(
  data: MutableExport,
  findingId: string,
  patch: Partial<MutableReview>,
): void {
  const finding = data.findings.find(
    (entry: { id: string }) => entry.id === findingId,
  );
  assert.ok(finding);
  Object.assign(finding.review, patch);
}

describe('public research export contract', () => {
  it('validates the sanitized fixture and pins revision, bundle and redaction', () => {
    const result = validatePublicResearchExport(fixture());
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.data.schemaVersion, 1);
    assert.equal(result.data.bundle.channel, 'stable');
    assert.equal(result.data.bundle.published, true);
    assert.equal(result.data.bundle.verified, true);
    assert.equal(
      result.data.dataset.revision.commit,
      '0123456789abcdef0123456789abcdef01234567',
    );
    assert.equal(result.data.redaction.status, 'complete');
    assert.ok(result.data.findings.length > 0);
  });

  it('fails closed for malformed, mismatched or unpublished exports', () => {
    const cases: Array<{
      name: string;
      mutate: (data: MutableExport) => void;
      code: string;
      expectation?: NonNullable<
        Parameters<typeof buildInsightsView>[2]
      >['expectation'];
    }> = [
      {
        name: 'unsupported schema version',
        mutate: (data) => {
          data.schemaVersion = 2;
        },
        code: 'unsupported-schema-version',
      },
      {
        name: 'missing dataset revision',
        mutate: (data) => {
          Reflect.deleteProperty(data.dataset, 'revision');
        },
        code: 'invalid-document',
      },
      {
        name: 'malformed revision commit',
        mutate: (data) => {
          data.dataset.revision.commit = 'main';
        },
        code: 'invalid-dataset-revision',
      },
      {
        name: 'missing redaction manifest',
        mutate: (data) => {
          Reflect.deleteProperty(data, 'redaction');
        },
        code: 'missing-redaction',
      },
      {
        name: 'failed export redaction',
        mutate: (data) => {
          data.redaction.status = 'failed';
        },
        code: 'redaction-failed',
      },
      {
        name: 'missing bundle identity',
        mutate: (data) => {
          Reflect.deleteProperty(data, 'bundle');
        },
        code: 'invalid-document',
      },
      {
        name: 'prerelease channel',
        mutate: (data) => {
          data.bundle.channel = 'dev';
        },
        code: 'channel-not-stable',
      },
      {
        name: 'unpublished bundle',
        mutate: (data) => {
          data.bundle.published = false;
        },
        code: 'bundle-not-published',
      },
      {
        name: 'unverified bundle',
        mutate: (data) => {
          data.bundle.verified = false;
        },
        code: 'bundle-not-verified',
      },
      {
        name: 'missing authentication state',
        mutate: (data) => {
          delete data.findings[0].review.authenticated;
        },
        code: 'invalid-document',
      },
      {
        name: 'unexpected private field',
        mutate: (data) => {
          data.findings[0].reviewTranscript = 'private transcript';
        },
        code: 'invalid-document',
      },
      {
        name: 'unsafe evidence URL',
        mutate: (data) => {
          data.findings[0].evidence.citations[0].url = 'javascript:alert(1)';
        },
        code: 'unsafe-url',
      },
      {
        name: 'duplicate finding id with different content',
        mutate: (data) => {
          data.findings[2].id = data.findings[0].id;
        },
        code: 'duplicate-finding',
      },
      {
        name: 'selected revision mismatch',
        mutate: () => {},
        code: 'dataset-revision-mismatch',
        expectation: {
          datasetRevision: 'ffffffffffffffffffffffffffffffffffffffff',
        },
      },
      {
        name: 'stable bundle mismatch',
        mutate: () => {},
        code: 'bundle-identity-mismatch',
        expectation: {
          bundle: {
            version: '1.4.3',
            digest: '9'.repeat(64),
            channel: 'stable',
          },
        },
      },
      {
        name: 'data-only revision mismatch against old pointer',
        mutate: (data) => {
          data.dataset.revision.commit =
            'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
          data.dataset.revision.digest = 'ab'.repeat(32);
        },
        code: 'dataset-revision-mismatch',
        expectation: {
          datasetRevision: '0123456789abcdef0123456789abcdef01234567',
        },
      },
    ];

    for (const testCase of cases) {
      const data = fixture();
      testCase.mutate(data);
      const view = buildInsightsView(data, insightsFixtureMetadata, {
        expectation: testCase.expectation,
      });
      assert.equal(view.status, 'unavailable', testCase.name);
      if (view.status === 'unavailable')
        assert.equal(view.code, testCase.code, testCase.name);
      assert.equal(buildInsightsJson(view), null, testCase.name);
      assert.equal(buildInsightsCsv(view), null, testCase.name);
      assert.equal(buildInsightsDownloads(view), null, testCase.name);
    }
  });

  it('accepts only authenticated, independently reviewed and redacted findings', () => {
    const cases: Array<{
      name: string;
      patch: Record<string, unknown>;
      reason: string;
      count: number;
    }> = [
      {
        name: 'self asserted',
        patch: { status: 'self-asserted', independent: false },
        reason: 'self-asserted',
        count: 1,
      },
      {
        name: 'forged reviewer',
        patch: { status: 'forged' },
        reason: 'reviewer-forged',
        count: 1,
      },
      {
        name: 'stale review status',
        patch: { status: 'stale' },
        reason: 'stale',
        count: 1,
      },
      {
        name: 'expired review',
        patch: { status: 'expired' },
        reason: 'expired',
        count: 1,
      },
      {
        name: 'not independent',
        patch: { independent: false },
        reason: 'unauthenticated',
        count: 2,
      },
      {
        name: 'review bound to another revision',
        patch: {
          reviewedDatasetCommit: 'ffffffffffffffffffffffffffffffffffffffff',
        },
        reason: 'review-binding-mismatch',
        count: 1,
      },
      {
        name: 'redaction manifest mismatch',
        patch: {},
        reason: 'redaction-manifest-mismatch',
        count: 1,
      },
      {
        name: 'redaction failed per finding',
        patch: { status: 'authenticated-independent' },
        reason: 'redaction-failed',
        count: 2,
      },
    ];

    for (const testCase of cases) {
      const data = fixture();
      const target = data.findings[2]!;
      if (testCase.name === 'redaction manifest mismatch') {
        target.redaction.manifestSha256 = 'ab'.repeat(32);
      } else if (testCase.name === 'redaction failed per finding') {
        target.redaction.status = 'failed';
        target.redaction.manifestSha256 = null;
      } else {
        setReview(data, target.id, testCase.patch);
      }

      const view = availableView(data);
      const ids = allFindingIds(view);
      assert.ok(!ids.includes(target.id), testCase.name);
      assert.equal(
        view.withheld.byReason[
          testCase.reason as keyof typeof view.withheld.byReason
        ],
        testCase.count,
        testCase.name,
      );
      const downloads = buildInsightsDownloads(view);
      assert.ok(downloads);
      assert.ok(!downloads.json.includes(target.id), testCase.name);
      assert.ok(!downloads.csv.includes(target.id), testCase.name);
    }

    const data = fixture();
    const unauth = data.findings[5]!;
    unauth.review.status = 'authenticated-independent';
    unauth.review.authenticated = true;
    unauth.review.independent = false;
    const view = availableView(data);
    assert.ok(!allFindingIds(view).includes(unauth.id));
    assert.equal(view.withheld.byReason.unauthenticated, 1);
  });

  it('drops duplicate observations without counting them twice', () => {
    const view = availableView(fixture());
    const app = appView(view);
    const base = versionView(app, '3.0.0').findings;
    assert.deepEqual(
      base.map((finding) => finding.id),
      ['obs-com-example-reader-3.0.0-000', 'obs-com-example-reader-3.0.0-002'],
    );
    assert.equal(view.denominators?.acceptedFindings, 4);
    const ids = allFindingIds(view);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(!ids.includes('obs-com-example-reader-3.0.0-001'));
  });

  it('joins exact package, version, variant and version code without combining', () => {
    const view = availableView(fixture());
    const app = appView(view);
    assert.equal(app.selectedVersion, '3.0.0');
    assert.equal(app.selectedVariant, 'base');
    assert.equal(app.selectedVersionCode, 300);

    const current = versionView(app, '3.0.0');
    assert.equal(current.support, 'supported');
    assert.deepEqual(Object.keys(current.declaredVersionCodes ?? {}), [
      'arm64',
      'base',
    ]);
    const base = current.variants.find((variant) => variant.variant === 'base');
    const arm64 = current.variants.find(
      (variant) => variant.variant === 'arm64',
    );
    assert.ok(base);
    assert.ok(arm64);
    assert.equal(base.artifacts[0]?.versionCode, 300);
    assert.equal(base.artifacts[0]?.versionCodeMatch, true);
    assert.equal(arm64.artifacts[0]?.versionCode, 301);
    assert.equal(arm64.artifacts[0]?.versionCodeMatch, true);
    assert.deepEqual(
      arm64.findings.map((finding) => finding.id),
      ['obs-com-example-reader-3.0.0-003'],
    );
    assert.ok(
      base.findings.every((finding) => finding.versionCode === 300),
      'base findings must not include arm64 observations',
    );

    const selected = availableView(fixture(), {
      selection: {
        variants: {
          [insightsVersionKey('com.example.reader', '3.0.0')]: 'arm64',
        },
      },
    });
    const selectedApp = appView(selected);
    assert.equal(selectedApp.selectedVariant, 'arm64');
    assert.equal(selectedApp.selectedVersionCode, 301);
    assert.deepEqual(
      selectedApp.findings.map((finding) => finding.id),
      ['obs-com-example-reader-3.0.0-003'],
    );
  });

  it('keeps supported and historical targets distinct and missing research unknown', () => {
    const view = availableView(fixture());
    const app = appView(view);
    const missing = versionView(app, '2.0.0');
    assert.equal(missing.support, 'supported');
    assert.equal(missing.researchState, 'missing');
    assert.equal(missing.denominators, null);
    assert.deepEqual(missing.findings, []);
    assert.equal(missing.variants[0]?.researchState, 'missing');

    const historical = versionView(app, '1.9.0');
    assert.equal(historical.support, 'historical');
    assert.equal(historical.researchState, 'observed');
    assert.equal(historical.denominators?.acceptedFindings, 1);
    const historicalFinding = historical.findings[0];
    assert.equal(historicalFinding.presence, 'not-detected-in-scope');
    assert.equal(historicalFinding.coverage.patch?.optionPredicate, null);
    assert.equal(historicalFinding.coverage.optionMatch, true);
  });

  it('separates unknown implementations and providers from known counts', () => {
    const view = availableView(fixture());
    const app = appView(view);
    const current = versionView(app, '3.0.0');
    assert.equal(current.denominators?.acceptedFindings, 2);
    assert.equal(current.denominators?.knownImplementationObservations, 1);
    assert.equal(current.denominators?.unknownImplementationObservations, 1);
    assert.equal(current.denominators?.distinctImplementations, 1);
    assert.equal(current.denominators?.distinctProviders, 1);
    assert.equal(current.denominators?.presence.unknown, 1);
    assert.equal(current.denominators?.coverage.targeted, 1);
    assert.equal(current.denominators?.coverage.partial, 1);
    assert.equal(view.denominators?.distinctApps, 1);
    assert.equal(view.denominators?.distinctImplementations, 2);
    assert.equal(view.denominators?.distinctProviders, 2);
    assert.equal(
      view.implementations.find((entry) => entry.id === 'impl-analytics')
        ?.observationCount,
      2,
    );
  });

  it('simulates declared patch options without claiming traffic', () => {
    const defaultView = availableView(fixture());
    const defaultFindings = appView(defaultView).findings;
    const networkTrue = defaultFindings.find(
      (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
    );
    const networkFalse = defaultFindings.find(
      (finding) => finding.id === 'obs-com-example-reader-3.0.0-002',
    );
    assert.equal(networkTrue?.coverage.optionMatch, true);
    assert.equal(networkFalse?.coverage.optionMatch, false);
    assert.equal(
      versionView(appView(defaultView), '3.0.0').denominators?.coverage
        .targeted,
      1,
    );

    const selectedView = availableView(fixture(), {
      selection: {
        patchOptions: {
          'Disable analytics': { network: false },
        },
      },
    });
    const selectedFindings = appView(selectedView).findings;
    assert.equal(
      selectedFindings.find(
        (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
      )?.coverage.optionMatch,
      false,
    );
    assert.equal(
      selectedFindings.find(
        (finding) => finding.id === 'obs-com-example-reader-3.0.0-002',
      )?.coverage.optionMatch,
      true,
    );
    // Option selection changes declared matching only, never coverage counts.
    assert.deepEqual(
      versionView(appView(selectedView), '3.0.0').denominators?.coverage,
      versionView(appView(defaultView), '3.0.0').denominators?.coverage,
    );

    const unknownPatch = fixture();
    unknownPatch.findings[1]!.coverage.patch!.patchId = 'missing-patch';
    const unknownView = availableView(unknownPatch);
    const unknownFinding = appView(unknownView).findings.find(
      (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
    );
    assert.equal(unknownFinding?.coverage.patchResolved, false);
    assert.equal(unknownFinding?.coverage.optionMatch, 'unknown');
    assert.equal(
      versionView(appView(unknownView), '3.0.0').denominators?.optionMatches
        ?.unknown,
      1,
    );

    const invalidType = fixture();
    invalidType.findings[1]!.coverage.patch!.optionPredicate = {
      network: 'yes',
    };
    const invalidView = availableView(invalidType);
    assert.equal(
      appView(invalidView).findings.find(
        (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
      )?.coverage.optionMatch,
      'unknown',
    );

    const stringOption = fixture();
    stringOption.findings[1]!.coverage.patch!.optionPredicate = {
      mode: 'strict',
    };
    const stringDefault = availableView(stringOption);
    assert.equal(
      appView(stringDefault).findings.find(
        (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
      )?.coverage.optionMatch,
      false,
    );
    const stringSelected = availableView(stringOption, {
      selection: {
        patchOptions: { 'Disable analytics': { mode: 'strict' } },
      },
    });
    assert.equal(
      appView(stringSelected).findings.find(
        (finding) => finding.id === 'obs-com-example-reader-3.0.0-000',
      )?.coverage.optionMatch,
      true,
    );
  });

  it('treats an authenticated review from another revision as stale, not absent', () => {
    const data = fixture();
    setReview(data, data.findings[0].id, {
      reviewedDatasetCommit: 'ffffffffffffffffffffffffffffffffffffffff',
    });
    const view = availableView(data);
    assert.equal(view.withheld.byReason['review-binding-mismatch'], 1);
    assert.ok(!allFindingIds(view).includes(data.findings[0].id));
    assert.equal(
      versionView(appView(view), '3.0.0').denominators?.acceptedFindings,
      2,
      'the duplicate accepted record remains separate from the stale review',
    );
  });

  it('shows an empty but available state without fabricating absence', () => {
    const data = fixture();
    data.findings = [];
    const view = availableView(data);
    assert.equal(view.isEmpty, true);
    assert.deepEqual(view.implementations, []);
    assert.equal(view.denominators, null);
    const app = appView(view);
    assert.equal(app.researchState, 'missing');
    assert.equal(app.findings.length, 0);
    assert.equal(app.denominators, null);
    assert.equal(versionView(app, '3.0.0').researchState, 'missing');
    assert.equal(versionView(app, '3.0.0').denominators, null);

    const downloads = buildInsightsDownloads(view);
    assert.ok(downloads);
    const json = JSON.parse(downloads.json) as DownloadPayload;
    assert.deepEqual(json.findings, []);
    assert.equal(json.scope.missingResearch, true);
    assert.equal(json.scope.findings, 0);
  });

  it('advances a data-only revision without changing the stable bundle', () => {
    const initial = availableView(fixture());
    const next = fixture();
    next.dataset.revision.commit = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
    next.dataset.revision.digest = 'ab'.repeat(32);
    next.dataset.digests.observations = 'cd'.repeat(32);
    for (const finding of next.findings)
      finding.review.reviewedDatasetCommit =
        'abcdefabcdefabcdefabcdefabcdefabcdefabcd';

    const advanced = availableView(next, {
      expectation: {
        datasetRevision: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        bundle: {
          version: initial.metadata.bundle.version,
          digest: initial.metadata.bundle.digest,
          channel: initial.metadata.bundle.channel,
        },
      },
    });
    assert.equal(
      advanced.metadata.dataset.revision.commit,
      'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
    );
    assert.deepEqual(advanced.metadata.bundle, initial.metadata.bundle);
    assert.equal(
      advanced.metadata.bundle.version,
      initial.metadata.bundle.version,
    );
    const before = buildInsightsJson(initial);
    const after = buildInsightsJson(advanced);
    assert.ok(before && after);
    assert.notEqual(before, after);
    const beforePayload = JSON.parse(before) as DownloadPayload;
    const afterPayload = JSON.parse(after) as DownloadPayload;
    assert.deepEqual(afterPayload.bundle, beforePayload.bundle);
    assert.notEqual(
      afterPayload.dataset.revision.commit,
      beforePayload.dataset.revision.commit,
    );

    const reverted = buildInsightsView(next, insightsFixtureMetadata, {
      expectation: {
        datasetRevision: '0123456789abcdef0123456789abcdef01234567',
      },
    });
    assert.equal(reverted.status, 'unavailable');

    const rolledBack = availableView(fixture(), {
      expectation: {
        datasetRevision: '0123456789abcdef0123456789abcdef01234567',
        bundle: initial.metadata.bundle,
      },
    });
    assert.deepEqual(rolledBack.metadata.dataset, initial.metadata.dataset);
    assert.equal(buildInsightsJson(rolledBack), before);
  });

  it('rejects unsafe URLs and neutralizes spreadsheet formulas', () => {
    assert.equal(isSafePublicUrl('https://example.com/report'), true);
    assert.equal(isSafePublicUrl('/insights/methodology'), true);
    assert.equal(isSafePublicUrl('//evil.example/report'), false);
    assert.equal(isSafePublicUrl('javascript:alert(1)'), false);
    assert.equal(isSafePublicUrl('https://user:pass@example.com/'), false);
    assert.equal(isSafePublicUrl('/../secret'), false);
    assert.equal(isSafePublicUrl('/%2e%2e/secret'), false);
    assert.equal(isSafePublicUrl('https://example.com/\n'), false);

    const unsafe = fixture();
    unsafe.findings[0].evidence.citations[0].url = 'data:text/html,<script>';
    assert.equal(
      buildInsightsView(unsafe, insightsFixtureMetadata).status,
      'unavailable',
    );

    const controlled = fixture();
    controlled.findings[0].evidence.citations[0].label = 'bad\u0007label';
    assert.equal(
      buildInsightsView(controlled, insightsFixtureMetadata).status,
      'unavailable',
    );

    const formula = fixture();
    formula.findings[1]!.implementation!.name = '=SUM(A1:A2), "quoted"';
    const view = availableView(formula);
    const csv = buildInsightsCsv(view);
    assert.ok(csv);
    assert.ok(csv.includes(`"'=SUM(A1:A2), ""quoted"""`));
    assert.ok(!csv.includes(',=SUM('));
    const json = buildInsightsJson(view);
    assert.ok(json);
    assert.ok(json.includes('=SUM(A1:A2)'));
    assert.ok(!json.includes('javascript:'));
  });

  it('produces byte-reproducible JSON and CSV downloads', () => {
    const first = availableView(fixture());
    const reversed = fixture();
    reversed.findings.reverse();
    const second = availableView(reversed);

    const firstJson = buildInsightsJson(first);
    const secondJson = buildInsightsJson(second);
    const firstCsv = buildInsightsCsv(first);
    const secondCsv = buildInsightsCsv(second);
    assert.ok(firstJson && secondJson && firstCsv && secondCsv);
    assert.equal(firstJson, secondJson);
    assert.equal(firstCsv, secondCsv);
    assert.equal(buildInsightsJson(first), buildInsightsJson(first));

    const payload = JSON.parse(firstJson) as DownloadPayload;
    assert.equal(payload.schemaVersion, 1);
    assert.equal(payload.kind, 'insights-public-research-download');
    assert.equal(
      payload.dataset.revision.commit,
      first.metadata.dataset.revision.commit,
    );
    assert.deepEqual(payload.bundle, first.metadata.bundle);
    assert.equal(payload.methodology.url, first.metadata.methodology.url);
    assert.equal(payload.findings.length, 4);
    for (const finding of payload.findings) {
      assert.equal(finding.review.status, 'authenticated-independent');
      assert.equal(finding.redaction.status, 'complete');
      assert.ok(!('transcript' in finding));
      assert.ok(!('reviewTranscript' in finding));
    }
    assert.ok(!firstJson.includes('Unreviewed observation'));
    assert.ok(!firstJson.includes('observation awaiting redaction'));
    assert.ok(firstCsv.startsWith('"schemaVersion","datasetRevision"'));
    assert.ok(firstCsv.endsWith('\n'));
  });
});
