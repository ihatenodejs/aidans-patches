import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from './canonical';
import { publishInsights } from './publish-insights';
import { verifyPublication } from './verify-publication';

const cli = fileURLToPath(new URL('./verify-publication.ts', import.meta.url));
const workspaces: string[] = [];
const hex = (character: string) => character.repeat(64);

afterEach(() => {
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'verify-publication-'));
  workspaces.push(root);
  return root;
}

function exportValue(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'insights-public-research',
    dataset: {
      revision: { commit: 'a'.repeat(40), digest: hex('1') },
      digests: {
        observations: hex('2'),
        coverage: hex('3'),
        registry: hex('4'),
        manifest: hex('5'),
      },
    },
    bundle: {
      version: '1.2.3',
      digest: hex('6'),
      channel: 'stable',
      published: true,
      verified: true,
    },
    methodology: {
      url: 'https://morphe.software/insights/methodology',
      version: '2026-12-09',
    },
    redaction: {
      status: 'complete',
      manifestSha256: hex('7'),
      policyVersion: '2026-12-09',
    },
    findings: [],
  };
}

function writeExport(path: string, value: unknown = exportValue()): void {
  writeFileSync(path, canonicalJson(value), 'utf8');
}

function publish(
  root: string,
  name = 'one',
): {
  exportPath: string;
  pointerPath: string;
  pointerSha: string;
} {
  const exportPath = join(root, `${name}.json`);
  writeExport(exportPath);
  const pointerPath = join(root, `${name}-pointer.json`);
  const result = publishInsights({
    exportPath,
    publicationId: `publication-${name}`,
    publishedAt: '2026-12-09T00:00:00.000Z',
    outputPath: pointerPath,
  });
  return { exportPath, pointerPath, pointerSha: result.pointerSha256 };
}

describe('verify publication', () => {
  test('verifies a valid pointer/export pair', () => {
    const root = workspace();
    const pair = publish(root);
    const result = verifyPublication({
      pointerPath: pair.pointerPath,
      exportPath: pair.exportPath,
      expectedDatasetCommit: 'a'.repeat(40),
      expectedBundleDigest: hex('6'),
      expectedBundleVersion: '1.2.3',
    });
    expect(result.pointerSha256).toBe(pair.pointerSha);
    expect(result.dataset.revision.commit).toBe('a'.repeat(40));
    expect(result.bundle.version).toBe('1.2.3');
    expect(result.findings).toBe(0);
    expect(result.previousPointerSha256).toBeNull();
  });

  test('rejects an export changed after pointer creation', () => {
    const root = workspace();
    const pair = publish(root);
    const changed = exportValue();
    const changedBundle = changed.bundle as Record<string, unknown>;
    changedBundle.digest = hex('9');
    writeExport(pair.exportPath, changed);
    expect(() =>
      verifyPublication({
        pointerPath: pair.pointerPath,
        exportPath: pair.exportPath,
      }),
    ).toThrow('digest');
  });

  test('rejects wrong expected dataset or bundle identities', () => {
    const root = workspace();
    const pair = publish(root);
    expect(() =>
      verifyPublication({
        pointerPath: pair.pointerPath,
        exportPath: pair.exportPath,
        expectedDatasetCommit: 'b'.repeat(40),
      }),
    ).toThrow('dataset');
    expect(() =>
      verifyPublication({
        pointerPath: pair.pointerPath,
        exportPath: pair.exportPath,
        expectedBundleDigest: hex('9'),
      }),
    ).toThrow('bundle');
    expect(() =>
      verifyPublication({
        pointerPath: pair.pointerPath,
        exportPath: pair.exportPath,
        expectedBundleVersion: '9.9.9',
      }),
    ).toThrow('bundle');
  });

  test('verifies predecessor linkage and rejects a missing previous pointer', () => {
    const root = workspace();
    const first = publish(root, 'first');
    const secondExport = join(root, 'second.json');
    const secondValue = exportValue();
    const secondDataset = secondValue.dataset as Record<string, unknown>;
    secondDataset.revision = {
      commit: 'b'.repeat(40),
      digest: hex('8'),
    };
    writeExport(secondExport, secondValue);
    const secondPointer = join(root, 'second-pointer.json');
    const second = publishInsights({
      exportPath: secondExport,
      publicationId: 'publication-second',
      publishedAt: '2026-12-09T01:00:00.000Z',
      outputPath: secondPointer,
      previousPointerPath: first.pointerPath,
    });
    expect(
      verifyPublication({
        pointerPath: secondPointer,
        exportPath: secondExport,
        previousPointerPath: first.pointerPath,
      }).previousPointerSha256,
    ).toBe(second.previousPointerSha256);
    expect(() =>
      verifyPublication({
        pointerPath: secondPointer,
        exportPath: secondExport,
      }),
    ).toThrow('previous');
  });

  test('supports the read-only CLI and fails closed', () => {
    const root = workspace();
    const pair = publish(root);
    const ok = spawnSync(
      process.execPath,
      [cli, '--pointer', pair.pointerPath, '--export', pair.exportPath],
      { encoding: 'utf8' },
    );
    expect(ok.status).toBe(0);
    const bad = spawnSync(
      process.execPath,
      [
        cli,
        '--pointer',
        pair.pointerPath,
        '--export',
        pair.exportPath,
        '--expected-dataset-commit',
        'b'.repeat(40),
      ],
      { encoding: 'utf8' },
    );
    expect(bad.status).toBe(1);
  });
});
