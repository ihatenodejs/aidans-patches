import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPromotionBackup,
  restorePromotionBackup,
} from './promotion-backup';

const cli = fileURLToPath(new URL('./promotion-backup.ts', import.meta.url));
const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0))
    rmSync(workspace, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'promotion-backup-'));
  workspaces.push(root);
  return root;
}

function promotionDatabase(path: string): void {
  const db = new Database(path);
  try {
    db.run('CREATE TABLE promotion_schema_version (version INTEGER NOT NULL)');
    db.run('INSERT INTO promotion_schema_version (version) VALUES (7)');
    db.run(
      'CREATE TABLE promotion_data (id INTEGER PRIMARY KEY, value TEXT NOT NULL)',
    );
    db.run("INSERT INTO promotion_data (value) VALUES ('kept')");
  } finally {
    db.close();
  }
}

function queryValue(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    const row = db.query('SELECT value FROM promotion_data LIMIT 1').get() as {
      value: string;
    } | null;
    return row?.value ?? '';
  } finally {
    db.close();
  }
}

describe('promotion SQLite backup', () => {
  test('creates a consistent snapshot and restores it', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    promotionDatabase(source);
    const backup = join(root, 'backup.sqlite');
    const result = createPromotionBackup({
      sourcePath: source,
      outputPath: backup,
    });
    expect(result.schemaVersion).toBe(7);
    expect(result.bytes).toBeGreaterThan(0);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(queryValue(backup)).toBe('kept');

    const target = join(root, 'restored.sqlite');
    const restored = restorePromotionBackup({
      backupPath: backup,
      targetPath: target,
    });
    expect(restored.schemaVersion).toBe(7);
    expect(restored.sha256).toBe(result.sha256);
    expect(queryValue(target)).toBe('kept');
  });

  test('rejects an existing target unless replace is explicit', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    promotionDatabase(source);
    const backup = join(root, 'backup.sqlite');
    createPromotionBackup({ sourcePath: source, outputPath: backup });
    const target = join(root, 'target.sqlite');
    promotionDatabase(target);
    expect(() =>
      restorePromotionBackup({ backupPath: backup, targetPath: target }),
    ).toThrow('exists');
    const restored = restorePromotionBackup({
      backupPath: backup,
      targetPath: target,
      replace: true,
    });
    expect(restored.schemaVersion).toBe(7);
  });

  test('rejects live sidecars and symlinked paths', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    promotionDatabase(source);
    const backup = join(root, 'backup.sqlite');
    createPromotionBackup({ sourcePath: source, outputPath: backup });
    const target = join(root, 'target.sqlite');
    writeFileSync(`${target}-wal`, 'stale', 'utf8');
    expect(() =>
      restorePromotionBackup({ backupPath: backup, targetPath: target }),
    ).toThrow('sidecar');

    const link = join(root, 'source-link.sqlite');
    symlinkSync(source, link);
    expect(() =>
      createPromotionBackup({ sourcePath: link, outputPath: join(root, 'b') }),
    ).toThrow('regular file');
    expect(() =>
      createPromotionBackup({
        sourcePath: 'relative.sqlite',
        outputPath: join(root, 'c'),
      }),
    ).toThrow('absolute');
  });

  test('rejects a non-promotion or corrupt backup', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    const db = new Database(source);
    db.run('CREATE TABLE unrelated (id INTEGER)');
    db.close();
    expect(() =>
      createPromotionBackup({
        sourcePath: source,
        outputPath: join(root, 'backup.sqlite'),
      }),
    ).toThrow('promotion');

    const corrupt = join(root, 'corrupt.sqlite');
    writeFileSync(corrupt, 'not sqlite', 'utf8');
    expect(() =>
      restorePromotionBackup({
        backupPath: corrupt,
        targetPath: join(root, 'target.sqlite'),
      }),
    ).toThrow();
  });

  test('does not create a backup when the output already exists', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    promotionDatabase(source);
    const output = join(root, 'backup.sqlite');
    writeFileSync(output, 'existing', 'utf8');
    expect(() =>
      createPromotionBackup({ sourcePath: source, outputPath: output }),
    ).toThrow('exists');
    expect(readFileSync(output, 'utf8')).toBe('existing');
  });

  test('supports the explicit CLI backup and restore commands', () => {
    const root = workspace();
    const source = join(root, 'source.sqlite');
    promotionDatabase(source);
    const backup = join(root, 'backup.sqlite');
    const backed = spawnSync(
      process.execPath,
      [cli, 'backup', '--source', source, '--output', backup],
      { encoding: 'utf8' },
    );
    expect(backed.status).toBe(0);
    expect(existsSync(backup)).toBe(true);

    const target = join(root, 'target.sqlite');
    const restored = spawnSync(
      process.execPath,
      [cli, 'restore', '--backup', backup, '--target', target],
      { encoding: 'utf8' },
    );
    expect(restored.status).toBe(0);
    expect(queryValue(target)).toBe('kept');
  });
});
