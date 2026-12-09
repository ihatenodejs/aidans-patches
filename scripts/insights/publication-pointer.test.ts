// Synthetic fixtures only. Nothing here is production research, a real release,
// a real reviewer, or publication authorization.
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicationPointer,
  publicationPointerSha256,
  readPublicationPointerFile,
  rollbackPublicationPointer,
  verifyPublicationPointer,
  writePublicationPointerFile,
  type PublicationPointerDraft,
  type PublicationPointerErrorCode,
  type PublicationPointerVerification,
} from './publication-pointer';
import { canonicalJson } from './canonical';

const cli = fileURLToPath(new URL('./publication-pointer.ts', import.meta.url));
const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

const hex = (character: string) => character.repeat(64);
const commit = (character: string) => character.repeat(40);
const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');

function draft(): PublicationPointerDraft {
  return {
    operation: 'research-only',
    publication: {
      id: 'insights-publication-2026-12-07',
      publishedAt: '2026-12-07T12:00:00.000Z',
    },
    dataset: {
      revision: { commit: commit('a'), digest: hex('1') },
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
      version: '2026-12-01',
    },
    redaction: {
      status: 'complete',
      manifestSha256: hex('7'),
      policyVersion: '2026-12-01',
    },
    export: { sha256: hex('8') },
  };
}

function draftAt(id: string, publishedAt: string): PublicationPointerDraft {
  const value = draft();
  return {
    ...value,
    publication: { id, publishedAt },
  };
}

function expectFailure(
  result: PublicationPointerVerification,
  code: PublicationPointerErrorCode,
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

function expectSuccess(
  result: PublicationPointerVerification,
): Extract<PublicationPointerVerification, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result;
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'insights-pointer-'));
  workspaces.push(root);
  return root;
}

describe('publication pointer document', () => {
  test('creates and verifies a genesis pointer', () => {
    const created = expectSuccess(createPublicationPointer(draft()));
    expect(created.document.schemaVersion).toBe(1);
    expect(created.document.kind).toBe('insights-stable-dataset-pointer');
    expect(created.document.operation).toBe('research-only');
    expect(created.document.bundle.channel).toBe('stable');
    expect(created.document.bundle.published).toBe(true);
    expect(created.document.bundle.verified).toBe(true);
    expect(created.document.redaction.status).toBe('complete');
    expect(created.document.previousPointerSha256).toBeNull();
    expect(created.json.endsWith('\n')).toBe(true);
    expect(created.sha256).toBe(sha256(created.json));

    const verified = expectSuccess(
      verifyPublicationPointer(created.document, {
        pointerSha256: created.sha256,
        exportSha256: hex('8'),
        datasetCommit: commit('a'),
        datasetDigest: hex('1'),
        datasetDigests: draft().dataset.digests,
        bundle: {
          version: '1.2.3',
          digest: hex('6'),
          channel: 'stable',
        },
        previousPointer: null,
      }),
    );
    expect(verified.json).toBe(created.json);
    expect(publicationPointerSha256(created.document)).toBe(created.sha256);
  });

  test('rejects missing, unknown and non-research fields', () => {
    const created = expectSuccess(createPublicationPointer(draft()));

    const missing = structuredClone(created.document) as Record<
      string,
      unknown
    >;
    delete missing.bundle;
    expectFailure(verifyPublicationPointer(missing), 'invalid-document');

    expectFailure(
      verifyPublicationPointer({
        ...created.document,
        bundleBump: true,
      }),
      'invalid-document',
    );

    expectFailure(
      verifyPublicationPointer({
        ...created.document,
        operation: 'bundle-release',
      }),
      'bundle-change-claimed',
    );

    expectFailure(
      verifyPublicationPointer({
        ...created.document,
        schemaVersion: 2,
      }),
      'unsupported-schema-version',
    );
  });

  test('rejects a non-full revision and malformed digests', () => {
    expectFailure(
      createPublicationPointer({
        ...draft(),
        dataset: {
          ...draft().dataset,
          revision: { commit: commit('a').slice(0, 12), digest: hex('1') },
        },
      }),
      'invalid-dataset-revision',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        dataset: {
          ...draft().dataset,
          revision: { commit: commit('a'), digest: 'x'.repeat(64) },
        },
      }),
      'invalid-dataset-digest',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        dataset: {
          ...draft().dataset,
          digests: { ...draft().dataset.digests, coverage: 'X'.repeat(64) },
        },
      }),
      'invalid-dataset-digest',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        bundle: { ...draft().bundle, digest: 'b'.repeat(63) },
      }),
      'invalid-bundle-identity',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        export: { sha256: 'not-a-digest' },
      }),
      'invalid-export-digest',
    );
  });

  test('rejects non-stable, unpublished and unverified bundles', () => {
    expectFailure(
      createPublicationPointer({
        ...draft(),
        bundle: {
          ...draft().bundle,
          channel: 'dev',
        } as unknown as PublicationPointerDraft['bundle'],
      }),
      'channel-not-stable',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        bundle: {
          ...draft().bundle,
          published: false,
        } as unknown as PublicationPointerDraft['bundle'],
      }),
      'bundle-not-published',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        bundle: {
          ...draft().bundle,
          verified: false,
        } as unknown as PublicationPointerDraft['bundle'],
      }),
      'bundle-not-verified',
    );
  });

  test('rejects incomplete or failed redaction', () => {
    expectFailure(
      createPublicationPointer({
        ...draft(),
        redaction: {
          ...draft().redaction,
          status: 'failed',
        } as unknown as PublicationPointerDraft['redaction'],
      }),
      'redaction-failed',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        redaction: {
          ...draft().redaction,
          status: 'partial',
        } as unknown as PublicationPointerDraft['redaction'],
      }),
      'missing-redaction',
    );
    expectFailure(
      createPublicationPointer({
        ...draft(),
        redaction: {
          ...draft().redaction,
          manifestSha256: 'partial',
        },
      }),
      'invalid-document',
    );
  });

  test('rejects mismatched selected facts and export digest', () => {
    const created = expectSuccess(createPublicationPointer(draft()));

    expectFailure(
      verifyPublicationPointer(created.document, {
        datasetCommit: commit('b'),
      }),
      'dataset-revision-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(created.document, {
        datasetDigest: hex('9'),
      }),
      'dataset-digest-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(created.document, {
        datasetDigests: {
          ...draft().dataset.digests,
          registry: hex('9'),
        },
      }),
      'dataset-digest-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(created.document, {
        bundle: {
          version: '1.2.4',
          digest: hex('6'),
          channel: 'stable',
        },
      }),
      'bundle-identity-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(created.document, {
        exportSha256: hex('9'),
      }),
      'export-digest-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(created.document, {
        pointerSha256: hex('9'),
      }),
      'pointer-digest-mismatch',
    );
  });

  test('rejects a tampered, missing or malformed previous pointer', () => {
    const first = expectSuccess(createPublicationPointer(draft()));
    const second = expectSuccess(
      createPublicationPointer(
        draftAt('publication-2', '2026-12-07T13:00:00.000Z'),
        {
          previous: first.document,
        },
      ),
    );
    expect(second.document.previousPointerSha256).toBe(first.sha256);

    const tampered = structuredClone(first.document) as unknown as Record<
      string,
      unknown
    >;
    (tampered.publication as Record<string, unknown>).id =
      'publication-tampered';
    expectFailure(
      verifyPublicationPointer(second.document, {
        previousPointer: tampered,
      }),
      'previous-pointer-mismatch',
    );

    expectFailure(
      verifyPublicationPointer(second.document, {
        previousPointer: null,
      }),
      'previous-pointer-mismatch',
    );
    expectFailure(
      verifyPublicationPointer(second.document, {
        previousPointer: {},
      }),
      'invalid-previous-pointer',
    );
    expectFailure(
      verifyPublicationPointer(first.document, {
        previousPointer: first.document,
      }),
      'previous-pointer-mismatch',
    );

    const unverifiedPrevious = structuredClone(first.document) as Record<
      string,
      unknown
    >;
    (unverifiedPrevious.bundle as Record<string, unknown>).verified = false;
    expectFailure(
      createPublicationPointer(
        draftAt('publication-3', '2026-12-07T14:00:00.000Z'),
        { previous: unverifiedPrevious },
      ),
      'bundle-not-verified',
    );
  });

  test('produces deterministic canonical bytes', () => {
    const first = expectSuccess(createPublicationPointer(draft()));
    const second = expectSuccess(createPublicationPointer(draft()));
    expect(second.json).toBe(first.json);
    expect(second.sha256).toBe(first.sha256);

    const reordered = {
      previousPointerSha256: first.document.previousPointerSha256,
      export: first.document.export,
      redaction: first.document.redaction,
      methodology: first.document.methodology,
      bundle: first.document.bundle,
      dataset: first.document.dataset,
      publication: first.document.publication,
      operation: first.document.operation,
      kind: first.document.kind,
      schemaVersion: first.document.schemaVersion,
    };
    const verified = expectSuccess(verifyPublicationPointer(reordered));
    expect(verified.json).toBe(first.json);
    expect(verified.sha256).toBe(first.sha256);
  });
});

describe('publication pointer rollback', () => {
  test('re-points to the previous verified revision without rewriting it', () => {
    const first = expectSuccess(createPublicationPointer(draft()));
    const second = expectSuccess(
      createPublicationPointer(
        draftAt('publication-2', '2026-12-07T13:00:00.000Z'),
        {
          previous: first.document,
        },
      ),
    );

    const rolledBack = expectSuccess(
      rollbackPublicationPointer({
        current: second.document,
        previous: first.document,
        publication: {
          id: 'publication-rollback',
          publishedAt: '2026-12-08T09:00:00.000Z',
        },
      }),
    );

    expect(rolledBack.document.dataset).toEqual(first.document.dataset);
    expect(rolledBack.document.bundle).toEqual(first.document.bundle);
    expect(rolledBack.document.methodology).toEqual(first.document.methodology);
    expect(rolledBack.document.redaction).toEqual(first.document.redaction);
    expect(rolledBack.document.export).toEqual(first.document.export);
    expect(rolledBack.document.publication.id).toBe('publication-rollback');
    expect(rolledBack.document.previousPointerSha256).toBe(second.sha256);

    expectSuccess(
      verifyPublicationPointer(rolledBack.document, {
        previousPointer: second.document,
        datasetCommit: first.document.dataset.revision.commit,
        datasetDigest: first.document.dataset.revision.digest,
        exportSha256: first.document.export.sha256,
      }),
    );
  });

  test('rejects missing history, a stale target and an unverified target', () => {
    const first = expectSuccess(createPublicationPointer(draft()));
    const second = expectSuccess(
      createPublicationPointer(
        draftAt('publication-2', '2026-12-07T13:00:00.000Z'),
        {
          previous: first.document,
        },
      ),
    );
    const third = expectSuccess(
      createPublicationPointer(
        draftAt('publication-3', '2026-12-07T14:00:00.000Z'),
        {
          previous: second.document,
        },
      ),
    );

    expectFailure(
      rollbackPublicationPointer({
        current: first.document,
        previous: first.document,
        publication: {
          id: 'publication-rollback',
          publishedAt: '2026-12-08T09:00:00.000Z',
        },
      }),
      'missing-history',
    );

    expectFailure(
      rollbackPublicationPointer({
        current: third.document,
        previous: first.document,
        publication: {
          id: 'publication-rollback',
          publishedAt: '2026-12-08T09:00:00.000Z',
        },
      }),
      'previous-pointer-mismatch',
    );

    const unverified = structuredClone(first.document) as Record<
      string,
      unknown
    >;
    (unverified.bundle as Record<string, unknown>).verified = false;
    expectFailure(
      rollbackPublicationPointer({
        current: second.document,
        previous: unverified,
        publication: {
          id: 'publication-rollback',
          publishedAt: '2026-12-08T09:00:00.000Z',
        },
      }),
      'bundle-not-verified',
    );
  });

  test('rejects a current pointer that does not match its pinned digest', () => {
    const first = expectSuccess(createPublicationPointer(draft()));
    const second = expectSuccess(
      createPublicationPointer(
        draftAt('publication-2', '2026-12-07T13:00:00.000Z'),
        {
          previous: first.document,
        },
      ),
    );
    expectFailure(
      rollbackPublicationPointer({
        current: second.document,
        previous: first.document,
        expectedCurrentSha256: hex('9'),
        publication: {
          id: 'publication-rollback',
          publishedAt: '2026-12-08T09:00:00.000Z',
        },
      }),
      'pointer-digest-mismatch',
    );
  });
});

describe('publication pointer files', () => {
  test('round-trips canonical JSON through a regular file', () => {
    const created = expectSuccess(createPublicationPointer(draft()));
    const path = join(workspace(), 'pointer.json');
    const written = writePublicationPointerFile(path, created.document);
    expect(written.sha256).toBe(created.sha256);
    expect(readFileSync(path, 'utf8')).toBe(created.json);

    const read = expectSuccess(readPublicationPointerFile(path));
    expect(read.sha256).toBe(created.sha256);
    expect(read.document).toEqual(created.document);
  });

  test('rejects unsafe paths and symlinked targets', () => {
    const root = workspace();
    const created = expectSuccess(createPublicationPointer(draft()));
    const path = join(root, 'pointer.json');
    writePublicationPointerFile(path, created.document);

    expect(() => readPublicationPointerFile('pointer.json')).toThrow(
      /absolute/,
    );
    expect(() => readPublicationPointerFile(`${root}/./pointer.json`)).toThrow(
      /relative/,
    );

    const link = join(root, 'link.json');
    symlinkSync(path, link);
    expect(() => readPublicationPointerFile(link)).toThrow(/symlink/);
    expect(() => writePublicationPointerFile(link, created.document)).toThrow(
      /symlink/,
    );

    expect(() => writePublicationPointerFile(root, created.document)).toThrow(
      /regular file/,
    );
  });

  test('rejects non-canonical pointer files', () => {
    const created = expectSuccess(createPublicationPointer(draft()));
    const path = join(workspace(), 'pointer.json');
    writeFileSync(path, JSON.stringify(created.document), 'utf8');
    expect(() => readPublicationPointerFile(path)).toThrow(/canonical/);
  });

  test('verifies through the read-only CLI', () => {
    const created = expectSuccess(createPublicationPointer(draft()));
    const path = join(workspace(), 'pointer.json');
    writePublicationPointerFile(path, created.document);

    const verified = spawnSync(
      process.execPath,
      [cli, 'verify', '--pointer', path, '--export-sha256', hex('8')],
      { encoding: 'utf8' },
    );
    expect(verified.status).toBe(0);
    const output = JSON.parse(verified.stdout) as {
      ok: boolean;
      sha256: string;
    };
    expect(output.ok).toBe(true);
    expect(output.sha256).toBe(created.sha256);

    const rejected = spawnSync(
      process.execPath,
      [cli, 'verify', '--pointer', path, '--export-sha256', hex('9')],
      { encoding: 'utf8' },
    );
    expect(rejected.status).toBe(1);
  });

  test('creates through the CLI with a verified predecessor', () => {
    const root = workspace();
    const first = expectSuccess(createPublicationPointer(draft()));
    const previousPath = join(root, 'previous.json');
    writePublicationPointerFile(previousPath, first.document);

    const configPath = join(root, 'draft.json');
    writeFileSync(
      configPath,
      canonicalJson(draftAt('publication-2', '2026-12-07T13:00:00.000Z')),
      'utf8',
    );
    const outputPath = join(root, 'pointer.json');
    const created = spawnSync(
      process.execPath,
      [
        cli,
        'create',
        '--config',
        configPath,
        '--output',
        outputPath,
        '--previous',
        previousPath,
      ],
      { encoding: 'utf8' },
    );
    expect(created.status).toBe(0);
    const verified = expectSuccess(readPublicationPointerFile(outputPath));
    expect(verified.document.previousPointerSha256).toBe(first.sha256);
    expect(verified.document.publication.id).toBe('publication-2');
  });

  test('create CLI rejects an invalid predecessor without writing', () => {
    const root = workspace();
    const first = expectSuccess(createPublicationPointer(draft()));
    const previousPath = join(root, 'previous.json');
    writePublicationPointerFile(previousPath, first.document);
    const configPath = join(root, 'draft.json');
    writeFileSync(
      configPath,
      canonicalJson(draftAt('publication-2', '2026-12-07T13:00:00.000Z')),
      'utf8',
    );
    const tamperedPath = join(root, 'tampered.json');
    writeFileSync(
      tamperedPath,
      canonicalJson({
        ...first.document,
        bundle: { ...first.document.bundle, verified: false },
      }),
      'utf8',
    );
    const outputPath = join(root, 'pointer.json');
    const rejected = spawnSync(
      process.execPath,
      [
        cli,
        'create',
        '--config',
        configPath,
        '--output',
        outputPath,
        '--previous',
        tamperedPath,
      ],
      { encoding: 'utf8' },
    );
    expect(rejected.status).toBe(1);
    expect(existsSync(outputPath)).toBe(false);
  });
});
