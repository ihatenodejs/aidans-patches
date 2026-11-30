import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from './canonical';
import { coverageFingerprint, sourceManifestFingerprint } from './fingerprints';
import type { Coverage } from './types';

const cli = fileURLToPath(new URL('./ci-inventory.ts', import.meta.url));
const roots: string[] = [];
const entries = (values: string[]) =>
  values.sort().map((value) => ({ value, description: value }));

// The fixture process deliberately runs with an empty PATH to prove the
// command is offline; Git is the only external binary enforcement needs.
const gitDirectory = (() => {
  const found = spawnSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  });
  const executable = (found.stdout ?? '').trim();
  return executable ? dirname(executable) : '';
})();

function manifestTarget(overrides: Record<string, unknown> = {}) {
  return {
    id: 'bf-com-example-synthetic-1',
    packageName: 'com.example.synthetic',
    version: '1',
    sourceRevision: 'c'.repeat(40),
    metadataSha256: 'c'.repeat(64),
    classification: 'current',
    ...overrides,
  };
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(options: { git?: boolean; manifestAtBase?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'insights-ci-inventory-'));
  const home = mkdtempSync(join(tmpdir(), 'insights-ci-inventory-home-'));
  roots.push(root, home);
  const put = (path: string, value: unknown) => {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(
      full,
      typeof value === 'string' ? value : canonicalJson(value),
    );
    return full;
  };
  const dataset = join(root, 'dataset');
  put('dataset/registry/providers.json', {
    documentType: 'provider-registry',
    schemaVersion: 1,
    providers: [
      {
        id: 'example-provider',
        name: 'Example Provider',
        officialLinks: ['https://example.com/'],
        aliases: [{ type: 'provider', value: 'example' }],
        corporateRelationships: [],
      },
    ],
  });
  put('dataset/registry/implementations.json', {
    documentType: 'implementation-registry',
    schemaVersion: 1,
    implementations: [
      {
        id: 'firebase-performance',
        providerId: 'example-provider',
        ownership: 'provider',
        category: 'diagnostics',
        description: 'Fixture',
        aliases: [{ type: 'implementation', value: 'performance' }],
        signatureDigests: [],
      },
    ],
  });
  put('dataset/registry/taxonomy.json', {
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
  });
  const metadata = put('metadata.json', {
    version: '1.0.0',
    patches: [
      {
        name: 'Synthetic patch',
        category: 'Privacy',
        options: [],
        compatiblePackages: [
          {
            packageName: 'com.example.synthetic',
            targets: [{ version: '1', versionCodes: null }],
          },
        ],
      },
    ],
  });
  const manifest = (targets: unknown[]) =>
    put('dataset/historical/backfill-manifest.json', {
      kind: 'insights-backfill-manifest',
      manifestVersion: 1,
      repository: {
        headRevision: 'b'.repeat(40),
        headTree: 'b'.repeat(40),
        shallow: false,
        complete: true,
        commitCount: 1,
        roots: [],
        heads: [],
        tags: [],
        missingBlobCount: 0,
      },
      targets,
      unresolved: [],
    });
  const git = (...args: string[]) =>
    spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  let base: string | null = null;
  if (options.git) {
    if (options.manifestAtBase !== false) manifest([manifestTarget()]);
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-qm', 'base');
    base = git('rev-parse', 'HEAD').stdout.trim();
  }
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [cli, '--metadata', metadata, '--dataset', dataset, ...args],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: gitDirectory,
          HOME: home,
          XDG_CACHE_HOME: join(home, 'cache'),
          BUN_INSTALL_CACHE_DIR: join(home, 'cache', 'bun'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          HTTP_PROXY: 'http://127.0.0.1:1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          ALL_PROXY: 'http://127.0.0.1:1',
          NO_PROXY: '',
        },
      },
    );
  return { root, metadata, put, run, manifest, base };
}

function snapshot(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (dir: string, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full, path);
      else files[path] = readFileSync(full, 'utf8');
    }
  };
  visit(root);
  return files;
}

function addStaleCoverage(
  put: (path: string, value: unknown) => string,
  digest = 'a'.repeat(64),
  bundleVersion = '1.0.0',
) {
  const revision = 'b'.repeat(40);
  const manifest = [{ path: 'patches/example.kt', sha256: digest }];
  const record: Coverage = {
    id: 'cov-com-example-synthetic-001',
    packageName: 'com.example.synthetic',
    patchId: 'Synthetic patch',
    metadataSha256: digest,
    bundleVersion,
    channel: 'stable',
    sourceRevision: revision,
    closureFingerprint: sourceManifestFingerprint(manifest),
    optionPredicate: null,
    appliesToVersions: ['1'],
    coverage: 'unknown',
    targetedCategories: [],
    verification: 'unknown',
    scopeNote: 'Synthetic fixture scope',
    mitigationClaimScope: 'Unknown',
    evidence: [],
    historicalAliases: [],
    author: 'Fixture author',
    scopeFingerprint: digest,
    predecessor: null,
    supersededBy: null,
    promotedFrom: null,
  };
  record.scopeFingerprint = coverageFingerprint(record);
  put('dataset/apps/com.example.synthetic/coverage.json', {
    documentType: 'app-coverage',
    schemaVersion: 1,
    packageName: record.packageName,
    sourceBindings: [
      {
        sourceRevision: revision,
        closureManifest: manifest,
        closureFingerprint: record.closureFingerprint,
        author: record.author,
      },
    ],
    sourceDecisions: [],
    releaseBindings: [
      {
        channel: record.channel,
        bundleVersion: record.bundleVersion,
        sourceRevision: revision,
        sourceTree: revision,
        generatedRevision: revision,
        metadataSha256: digest,
        assetName: 'synthetic.mpp',
        assetSha256: digest,
        releaseTag: `v${bundleVersion}`,
        provenanceRef: {
          type: 'git-commit',
          commit: revision,
          kind: 'git-history',
          asOf: '2026-01-01',
          note: 'Synthetic fixture only',
        },
      },
    ],
    coverage: [record],
    carryForwards: [],
    decisions: [],
  });
}

describe('CI warning-stage inventory', () => {
  test('reports missing approval as a limitation without asserting a gate or approval', () => {
    const { root, run } = fixture();
    const before = snapshot(root);
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.stage).toBe('pre-baseline-inventory');
    expect(output.limitations).toMatch(/baseline|policy|approval/i);
    expect(output.errors).toBe(
      output.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === 'error',
      ).length,
    );
    expect(output.warnings).toBe(
      output.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === 'warning',
      ).length,
    );
    expect(output.errors).toBeGreaterThan(0);
    expect(output.warningStageBlockingErrors).toBe(0);
    expect(output.warnings).toBeGreaterThan(0);
    expect(output.report.freshness).toBe('fresh-compiled');
    expect(output.limitations).toMatch(
      /not authenticated|no baseline.*authenticated/i,
    );
    expect(output.limitations).toMatch(
      /INS014 remains blocking for normal commands/,
    );
    expect(output.limitations).toMatch(/freshness.*caller-labelled/i);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'INS014', severity: 'error' }),
    );
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS004',
        severity: 'warning',
        packageName: 'com.example.synthetic',
        version: '1',
      }),
    );
    expect(snapshot(root)).toEqual(before);
  });

  test('rejects malformed metadata rather than treating it as a warning-stage gap', () => {
    const { root, put, run } = fixture();
    put('metadata.json', '{');
    const before = snapshot(root);
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.errors).toBeGreaterThan(0);
    expect(output.warningStageBlockingErrors).toBeGreaterThan(0);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'INS001', severity: 'error' }),
    );
    expect(snapshot(root)).toEqual(before);
  });

  test('rejects corrupt research even when approval is missing', () => {
    const { root, put, run } = fixture();
    put('dataset/registry/providers.json', '{');
    const before = snapshot(root);
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.errors).toBeGreaterThan(0);
    expect(output.warningStageBlockingErrors).toBeGreaterThan(0);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'INS014', severity: 'error' }),
    );
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'INS002', severity: 'error' }),
    );
    expect(snapshot(root)).toEqual(before);
  });

  test('rejects other validation errors alongside the missing-approval limitation', () => {
    const { root, put, run } = fixture();
    addStaleCoverage(put);
    const before = snapshot(root);
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.errors).toBeGreaterThan(0);
    expect(output.warningStageBlockingErrors).toBeGreaterThan(0);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'INS014', severity: 'error' }),
    );
    expect(output.report.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'INS002' }),
    );
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS009',
        severity: 'error',
        packageName: 'com.example.synthetic',
      }),
    );
    expect(snapshot(root)).toEqual(before);
  });

  test('accepts repeatable exact historical metadata snapshots for coverage', () => {
    const { root, metadata, put, run } = fixture();
    const historicalBytes = canonicalJson({
      ...JSON.parse(readFileSync(metadata, 'utf8')),
      version: '0.9.0',
    });
    const digest = createHash('sha256').update(historicalBytes).digest('hex');
    const historical = put('historical=metadata.json', historicalBytes);
    const otherBytes = `${historicalBytes} `;
    const otherDigest = createHash('sha256').update(otherBytes).digest('hex');
    const other = put('other.json', otherBytes);
    addStaleCoverage(put, digest, '0.9.0');
    const before = snapshot(root);
    const result = run(
      '--historical-metadata',
      `${digest}=${historical}`,
      '--historical-metadata',
      `${otherDigest}=${other}`,
    );
    expect(result.error).toBeUndefined();
    const output = JSON.parse(result.stdout);
    expect(result.status).toBe(0);
    expect(output.warningStageBlockingErrors).toBe(0);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS014',
        severity: 'error',
        packageName: null,
        version: null,
      }),
    );
    expect(output.limitations).toMatch(
      /INS014 remains blocking for normal commands/,
    );
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS013',
        severity: 'warning',
        message: expect.stringContaining('historical metadata bytes match'),
      }),
    );
    expect(output.report.diagnostics).not.toContainEqual(
      expect.objectContaining({
        code: 'INS009',
        message: expect.stringContaining('historical metadata'),
      }),
    );
    expect(output.errors).toBe(
      output.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === 'error',
      ).length,
    );
    expect(output.warnings).toBe(
      output.report.diagnostics.filter(
        (d: { severity: string }) => d.severity === 'warning',
      ).length,
    );
    expect(snapshot(root)).toEqual(before);
  });

  test('rejects malformed, duplicate, and mismatched historical metadata inputs', () => {
    const { metadata, run } = fixture();
    const digest = 'a'.repeat(64);
    for (const value of [
      'abc=file',
      `${'A'.repeat(64)}=file`,
      `${digest}=`,
      'no-separator',
    ]) {
      const result = run('--historical-metadata', value);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('--historical-metadata must be');
    }
    const duplicate = run(
      '--historical-metadata',
      `${digest}=${metadata}`,
      '--historical-metadata',
      `${digest}=${metadata}`,
    );
    expect(duplicate.status).not.toBe(0);
    expect(duplicate.stderr).toContain('Duplicate historical metadata digest');
    const mismatch = run('--historical-metadata', `${digest}=${metadata}`);
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain('does not match digest');
  });
});

describe('CI changed-target enforcement', () => {
  test('fails a changed target without research when the flag is enabled', () => {
    const { run, manifest, base } = fixture({ git: true });
    manifest([
      manifestTarget({
        sourceRevision: 'd'.repeat(40),
        metadataSha256: 'd'.repeat(64),
      }),
    ]);
    const result = run('--enforce-changed', '--base', base!);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.stage).toBe('changed-target-enforcement');
    expect(output.enforcement.ok).toBe(false);
    expect(output.enforcement.blocking).toBe(1);
    expect(output.enforcement.changedTargets).toEqual([
      expect.objectContaining({
        id: 'bf-com-example-synthetic-1',
        packageName: 'com.example.synthetic',
        version: '1',
        sourceRevision: 'd'.repeat(40),
        metadataSha256: 'd'.repeat(64),
        baseSourceRevision: 'c'.repeat(40),
        baseMetadataSha256: 'c'.repeat(64),
        status: 'research-missing',
      }),
    ]);
    expect(output.enforcement.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS_ENFORCE_CHANGED_TARGET_RESEARCH_MISSING',
        targetId: 'bf-com-example-synthetic-1',
        packageName: 'com.example.synthetic',
        version: '1',
      }),
    );
    expect(output.warningStageBlockingErrors).toBe(0);
  });

  test('keeps an unchanged pre-existing backlog as a warning', () => {
    const { run, base } = fixture({ git: true });
    const result = run('--enforce-changed', '--base', base!);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.enforcement.ok).toBe(true);
    expect(output.enforcement.changedTargets).toEqual([]);
    expect(output.warningStageBlockingErrors).toBe(0);
    expect(output.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS004',
        severity: 'warning',
        packageName: 'com.example.synthetic',
      }),
    );
  });

  test('fails closed when the base manifest is missing', () => {
    const { run, manifest, base } = fixture({
      git: true,
      manifestAtBase: false,
    });
    manifest([manifestTarget()]);
    const result = run('--enforce-changed', '--base', base!);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.enforcement.ok).toBe(false);
    expect(output.enforcement.changedTargets).toEqual([]);
    expect(output.enforcement.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'INS_ENFORCE_BASE_MISSING',
        targetId: null,
        packageName: null,
        version: null,
      }),
    );
  });

  test('keeps changed targets warning-only without the enforcement flag', () => {
    const { run, manifest } = fixture();
    manifest([
      manifestTarget({
        sourceRevision: 'd'.repeat(40),
        metadataSha256: 'd'.repeat(64),
      }),
    ]);
    const result = run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.stage).toBe('pre-baseline-inventory');
    expect(output.enforcement).toBeUndefined();
    expect(output.warningStageBlockingErrors).toBe(0);
    expect(output.warnings).toBeGreaterThan(0);
  });

  test('requires an explicit base commit for enforcement', () => {
    const { run } = fixture();
    const missingBase = run('--enforce-changed');
    expect(missingBase.status).toBe(2);
    expect(missingBase.stderr).toContain('Usage:');
    const baseWithoutFlag = run('--base', 'c'.repeat(40));
    expect(baseWithoutFlag.status).toBe(2);
    const malformedBase = run('--enforce-changed', '--base', 'not-a-commit');
    expect(malformedBase.status).toBe(2);
    expect(malformedBase.stderr).toContain('--base must be a full lowercase');
  });
});
