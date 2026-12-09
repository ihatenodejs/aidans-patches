import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPromotionBackup } from './promotion-backup-run';

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'promotion-backup-run-'));
  workspaces.push(root);
  return root;
}

function promotionDatabase(path: string): void {
  const db = new Database(path);
  try {
    db.run('CREATE TABLE promotion_schema_version (version INTEGER NOT NULL)');
    db.run('INSERT INTO promotion_schema_version (version) VALUES (7)');
    db.run('CREATE TABLE promotion_data (value TEXT NOT NULL)');
    db.run("INSERT INTO promotion_data (value) VALUES ('kept')");
  } finally {
    db.close();
  }
}

function config(root: string, source: string, backupDirectory: string): string {
  const path = join(root, 'backup.json');
  writeFileSync(
    path,
    JSON.stringify({
      kind: 'insights-promotion-backup-config',
      version: 1,
      sourcePath: source,
      backupDirectory,
      retentionDays: 30,
    }),
    'utf8',
  );
  chmodSync(path, 0o600);
  return path;
}

describe('scheduled promotion backup', () => {
  test('creates a timestamped verified backup and prunes matching old files', () => {
    const root = workspace();
    const source = join(root, 'state.sqlite');
    promotionDatabase(source);
    const backupDirectory = join(root, 'backups');
    mkdirSync(backupDirectory, { mode: 0o700 });
    const old = join(backupDirectory, 'promotion-20200101T000000000.sqlite');
    writeFileSync(old, 'old', 'utf8');
    const oldTime = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(old, oldTime, oldTime);
    const result = runPromotionBackup(
      config(root, source, backupDirectory),
      new Date('2026-12-09T12:00:00.000Z'),
    );
    expect(result.schemaVersion).toBe(7);
    expect(result.outputPath.endsWith('.sqlite')).toBe(true);
    expect(readdirSync(backupDirectory)).toContain(
      'promotion-20261209T120000000.sqlite',
    );
    expect(result.removed).toEqual(['promotion-20200101T000000000.sqlite']);
    expect(readdirSync(backupDirectory)).not.toContain(
      'promotion-20200101T000000000.sqlite',
    );
  });

  test('rejects a non-owner-only config and a non-directory backup path', () => {
    const root = workspace();
    const source = join(root, 'state.sqlite');
    promotionDatabase(source);
    const backupDirectory = join(root, 'backups');
    mkdirSync(backupDirectory, { mode: 0o700 });
    const path = config(root, source, backupDirectory);
    chmodSync(path, 0o644);
    expect(() => runPromotionBackup(path)).toThrow('owner-only');
    chmodSync(path, 0o600);
    const bad = config(root, source, join(root, 'missing'));
    expect(() => runPromotionBackup(bad)).toThrow('real directory');
  });
});
