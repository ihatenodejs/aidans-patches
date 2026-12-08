// Operator-only promotion SQLite backup and restore.
//
// The backup is a consistent SQLite snapshot created with VACUUM INTO after
// verifying that the source is an existing promotion database. Restore never
// runs against a live database: the target must be absent or explicitly
// replaceable, and any SQLite -wal/-shm sidecars must already be gone. No
// server, provider, GitHub or network action is performed.
import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export class PromotionBackupError extends Error {
  readonly code:
    | 'invalid-input'
    | 'unsafe-path'
    | 'invalid-source'
    | 'invalid-backup'
    | 'target-exists'
    | 'live-sidecars'
    | 'integrity-failed';

  constructor(code: PromotionBackupError['code'], message: string) {
    super(message);
    this.name = 'PromotionBackupError';
    this.code = code;
  }
}

function fail(code: PromotionBackupError['code'], message: string): never {
  throw new PromotionBackupError(code, message);
}

function absolutePath(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    value.includes('\0') ||
    !isAbsolute(value)
  )
    fail('unsafe-path', `${label} must be an absolute, non-empty path`);
  if (value.split(/[\\/]/u).some((part) => part === '.' || part === '..'))
    fail('unsafe-path', `${label} must not contain relative segments`);
  return resolve(value);
}

function regularFile(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) fail('invalid-source', `${label} does not exist`);
  if (stat.isSymbolicLink() || !stat.isFile())
    fail('invalid-source', `${label} must be a regular file`);
}

function directory(path: string, label: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) fail('unsafe-path', `${label} does not exist`);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    fail('unsafe-path', `${label} must be a real directory`);
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function checkpoint(path: string): { version: number; tables: number } {
  regularFile(path, 'backup');
  const db = new Database(path);
  try {
    const integrity = db.query('PRAGMA integrity_check').get() as {
      integrity_check: string;
    } | null;
    if (integrity?.integrity_check !== 'ok')
      fail('integrity-failed', 'SQLite integrity_check did not return ok');
    const schema = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'promotion_schema_version'",
      )
      .get() as { name: string } | null;
    if (schema === null)
      fail('invalid-backup', 'backup is not a promotion database');
    const row = db
      .query('SELECT version FROM promotion_schema_version LIMIT 1')
      .get() as { version: number } | null;
    if (row === null || !Number.isInteger(row.version) || row.version < 0)
      fail('invalid-backup', 'promotion schema version is invalid');
    const tables = db
      .query("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'")
      .get() as { count: number } | null;
    return { version: row.version, tables: tables?.count ?? 0 };
  } finally {
    db.close();
  }
}

function atomicReplace(path: string, bytes: Uint8Array): void {
  const parent = dirname(path);
  directory(parent, 'output directory');
  const temporary = join(
    parent,
    `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    let offset = 0;
    while (offset < bytes.length)
      offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

export interface PromotionBackupResult {
  readonly sourcePath: string;
  readonly outputPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly schemaVersion: number;
  readonly tables: number;
}

/**
 * Create a consistent promotion SQLite backup. The output must be new; no
 * existing backup or symlink is overwritten. The source is opened only for the
 * SQLite snapshot and is never mutated by this command.
 */
export function createPromotionBackup(input: {
  sourcePath: string;
  outputPath: string;
}): PromotionBackupResult {
  if (input === null || typeof input !== 'object')
    fail('invalid-input', 'backup input must be an object');
  const sourcePath = absolutePath(input.sourcePath, 'sourcePath');
  const outputPath = absolutePath(input.outputPath, 'outputPath');
  if (sourcePath === outputPath)
    fail('unsafe-path', 'backup output must differ from the source database');
  regularFile(sourcePath, 'source database');
  const outputStat = lstatSync(outputPath, { throwIfNoEntry: false });
  if (outputStat !== undefined)
    fail('target-exists', 'backup output already exists');

  const sourceVersion = checkpoint(sourcePath);
  const parent = dirname(outputPath);
  directory(parent, 'output directory');
  const temporary = join(
    parent,
    `.${outputPath.slice(outputPath.lastIndexOf('/') + 1)}.${process.pid}.${randomBytes(8).toString('hex')}.sqlite`,
  );
  const db = new Database(sourcePath);
  try {
    db.run('VACUUM INTO ?', [temporary]);
  } finally {
    db.close();
  }
  try {
    const bytes = readFileSync(temporary);
    const verified = checkpoint(temporary);
    if (verified.version !== sourceVersion.version)
      fail('integrity-failed', 'backup schema version changed');
    atomicReplace(outputPath, bytes);
    return {
      sourcePath,
      outputPath,
      sha256: sha256(bytes),
      bytes: bytes.length,
      schemaVersion: verified.version,
      tables: verified.tables,
    };
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

export interface PromotionRestoreResult {
  readonly backupPath: string;
  readonly targetPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly schemaVersion: number;
}

/**
 * Restore a verified backup to an explicit target. The target must be absent
 * unless `replace` is true. Existing -wal/-shm sidecars are rejected because
 * the service must be stopped and the previous database/sidecars reconciled
 * before replacement.
 */
export function restorePromotionBackup(input: {
  backupPath: string;
  targetPath: string;
  replace?: boolean;
}): PromotionRestoreResult {
  if (input === null || typeof input !== 'object')
    fail('invalid-input', 'restore input must be an object');
  const backupPath = absolutePath(input.backupPath, 'backupPath');
  const targetPath = absolutePath(input.targetPath, 'targetPath');
  if (backupPath === targetPath)
    fail('unsafe-path', 'restore target must differ from the backup');
  const backup = checkpoint(backupPath);
  const targetStat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (targetStat !== undefined) {
    if (!input.replace)
      fail('target-exists', 'restore target exists; pass replace explicitly');
    if (targetStat.isSymbolicLink() || !targetStat.isFile())
      fail('unsafe-path', 'restore target must be a regular file');
  }
  for (const suffix of ['-wal', '-shm']) {
    if (
      lstatSync(`${targetPath}${suffix}`, { throwIfNoEntry: false }) !==
      undefined
    )
      fail(
        'live-sidecars',
        `restore target has ${suffix}; stop the service and resolve sidecars first`,
      );
  }
  const bytes = readFileSync(backupPath);
  atomicReplace(targetPath, bytes);
  try {
    const restored = checkpoint(targetPath);
    if (restored.version !== backup.version)
      fail('integrity-failed', 'restored schema version changed');
    return {
      backupPath,
      targetPath,
      sha256: sha256(bytes),
      bytes: bytes.length,
      schemaVersion: restored.version,
    };
  } catch (error) {
    if (error instanceof PromotionBackupError) throw error;
    throw new PromotionBackupError(
      'integrity-failed',
      `restored database failed verification: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

const usage = `Usage: bun scripts/insights/promotion-backup.ts backup --source <sqlite> --output <sqlite>
       bun scripts/insights/promotion-backup.ts restore --backup <sqlite> --target <sqlite> [--replace]

  backup   Create a new consistent promotion database snapshot.
  restore  Restore a verified snapshot; --replace is required for an existing target.
  --help   Show this help.

No default paths, network, provider, service or GitHub action is performed.`;

function parseArgs(argv: string[]): {
  command: 'backup' | 'restore';
  source?: string;
  output?: string;
  backup?: string;
  target?: string;
  replace: boolean;
} {
  const command = argv[0];
  if (command !== 'backup' && command !== 'restore')
    fail('invalid-input', 'command must be backup or restore');
  const values: {
    source?: string;
    output?: string;
    backup?: string;
    target?: string;
    replace: boolean;
  } = { replace: false };
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      console.log(usage);
      process.exit(0);
    }
    if (argument === '--replace') {
      if (command !== 'restore')
        fail('invalid-input', '--replace is only valid for restore');
      values.replace = true;
      continue;
    }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--'))
      fail('invalid-input', `${argument} requires a value`);
    if (argument === '--source') values.source = value;
    else if (argument === '--output') values.output = value;
    else if (argument === '--backup') values.backup = value;
    else if (argument === '--target') values.target = value;
    else fail('invalid-input', `unknown argument ${argument}`);
  }
  if (command === 'backup') {
    if (values.source === undefined || values.output === undefined)
      fail('invalid-input', 'backup requires --source and --output');
    if (values.backup !== undefined || values.target !== undefined)
      fail('invalid-input', 'backup does not accept restore flags');
  } else {
    if (values.backup === undefined || values.target === undefined)
      fail('invalid-input', 'restore requires --backup and --target');
    if (values.source !== undefined || values.output !== undefined)
      fail('invalid-input', 'restore does not accept backup flags');
  }
  return { command, ...values };
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result =
      options.command === 'backup'
        ? createPromotionBackup({
            sourcePath: options.source!,
            outputPath: options.output!,
          })
        : restorePromotionBackup({
            backupPath: options.backup!,
            targetPath: options.target!,
            replace: options.replace,
          });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
