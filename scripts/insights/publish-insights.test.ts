import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from './canonical';
import { readPublicationPointerFile } from './publication-pointer';
import { publishInsights } from './publish-insights';

const cli = fileURLToPath(new URL('./publish-insights.ts', import.meta.url));
const workspaces: string[] = [];
const hex = (character: string) => character.repeat(64);

afterEach(() => {
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'publish-insights-'));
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

function writeExport(path: string, value: unknown = exportValue()): string {
  const text = canonicalJson(value);
  writeFileSync(path, text, 'utf8');
  return text;
}

describe('publish insights', () => {
  test('writes only a pointer from a valid canonical export', () => {
    const root = workspace();
    const exportPath = join(root, 'export.json');
    const text = writeExport(exportPath);
    const pointerPath = join(root, 'pointer.json');
    const result = publishInsights({
      exportPath,
      publicationId: 'publication-1',
      publishedAt: '2026-12-09T00:00:00.000Z',
      outputPath: pointerPath,
    });
    expect(result.exportSha256).toBe(
      new Bun.CryptoHasher('sha256').update(text).digest('hex'),
    );
    const pointer = readPublicationPointerFile(pointerPath);
    expect(pointer.ok).toBe(true);
    if (!pointer.ok) throw new Error(pointer.message);
    expect(pointer.document.operation).toBe('research-only');
    expect(pointer.document.dataset.revision.commit).toBe('a'.repeat(40));
    expect(pointer.document.export.sha256).toBe(result.exportSha256);
    expect(pointer.document.publication.id).toBe('publication-1');
  });

  test('links a second pointer to the verified previous pointer', () => {
    const root = workspace();
    const firstExport = join(root, 'first.json');
    writeExport(firstExport);
    const firstPointer = join(root, 'first-pointer.json');
    const first = publishInsights({
      exportPath: firstExport,
      publicationId: 'publication-1',
      publishedAt: '2026-12-09T00:00:00.000Z',
      outputPath: firstPointer,
    });

    const secondExport = join(root, 'second.json');
    const secondValue = exportValue();
    const secondText = canonicalJson({
      ...secondValue,
      dataset: {
        ...(secondValue.dataset as Record<string, unknown>),
        revision: {
          commit: 'b'.repeat(40),
          digest: hex('9'),
        },
      },
    });
    writeFileSync(secondExport, secondText, 'utf8');
    const secondPointer = join(root, 'second-pointer.json');
    const second = publishInsights({
      exportPath: secondExport,
      publicationId: 'publication-2',
      publishedAt: '2026-12-09T01:00:00.000Z',
      outputPath: secondPointer,
      previousPointerPath: firstPointer,
    });
    expect(second.previousPointerSha256).toBe(first.pointerSha256);
    const pointer = readPublicationPointerFile(secondPointer);
    expect(pointer.ok).toBe(true);
    if (!pointer.ok) throw new Error(pointer.message);
    expect(pointer.document.previousPointerSha256).toBe(first.pointerSha256);
  });

  test('rejects noncanonical or invalid exports and colliding output', () => {
    const root = workspace();
    const exportPath = join(root, 'export.json');
    writeExport(exportPath);
    const pointerPath = join(root, 'pointer.json');
    expect(() =>
      publishInsights({
        exportPath,
        publicationId: 'publication-1',
        publishedAt: '2026-12-09T00:00:00.000Z',
        outputPath: exportPath,
      }),
    ).toThrow('differ');

    const noncanonical = join(root, 'noncanonical.json');
    writeFileSync(noncanonical, JSON.stringify(exportValue()), 'utf8');
    expect(() =>
      publishInsights({
        exportPath: noncanonical,
        publicationId: 'publication-1',
        publishedAt: '2026-12-09T00:00:00.000Z',
        outputPath: pointerPath,
      }),
    ).toThrow('canonical');

    const invalid = join(root, 'invalid.json');
    writeFileSync(
      invalid,
      canonicalJson({ ...exportValue(), bundle: {} }),
      'utf8',
    );
    expect(() =>
      publishInsights({
        exportPath: invalid,
        publicationId: 'publication-1',
        publishedAt: '2026-12-09T00:00:00.000Z',
        outputPath: pointerPath,
      }),
    ).toThrow('public contract');
  });

  test('supports the explicit CLI and writes nothing on failure', () => {
    const root = workspace();
    const exportPath = join(root, 'export.json');
    writeExport(exportPath);
    const output = join(root, 'pointer.json');
    const published = spawnSync(
      process.execPath,
      [
        cli,
        '--export',
        exportPath,
        '--publication-id',
        'publication-1',
        '--published-at',
        '2026-12-09T00:00:00.000Z',
        '--output',
        output,
      ],
      { encoding: 'utf8' },
    );
    expect(published.status).toBe(0);
    expect(readFileSync(output, 'utf8')).toContain(
      'insights-stable-dataset-pointer',
    );

    const failedOutput = join(root, 'failed.json');
    const failed = spawnSync(
      process.execPath,
      [
        cli,
        '--export',
        exportPath,
        '--publication-id',
        'publication-1',
        '--published-at',
        'not-a-time',
        '--output',
        failedOutput,
      ],
      { encoding: 'utf8' },
    );
    expect(failed.status).toBe(1);
    expect(() => readFileSync(failedOutput)).toThrow();
  });
});
