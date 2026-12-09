// Scheduled promotion SQLite backup runner.
//
// Reads a protected config, writes one timestamped backup, verifies it through
// the existing backup primitive, and optionally prunes only matching regular
// backup files older than the configured retention. It never starts, stops or
// mutates the promotion service.
import {
  chmodSync,
  lstatSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  createPromotionBackup,
  PromotionBackupError,
} from './promotion-backup';

class SchedulerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromotionBackupRunError';
  }
}

function fail(message: string): never {
  throw new SchedulerError(message);
}

function absolutePath(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 4096 ||
    value.includes('\0') ||
    !isAbsolute(value)
  )
    fail(`${label} must be an absolute, non-empty path`);
  if (value.split(/[\\/]/u).some((part) => part === '.' || part === '..'))
    fail(`${label} must not contain relative segments`);
  return resolve(value);
}

export interface PromotionBackupRunConfig {
  readonly kind: 'insights-promotion-backup-config';
  readonly version: 1;
  readonly sourcePath: string;
  readonly backupDirectory: string;
  readonly retentionDays: number;
}

function parseConfig(input: unknown): PromotionBackupRunConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    fail('backup config must be an object');
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value).sort();
  if (
    keys.join(',') !==
    ['backupDirectory', 'kind', 'retentionDays', 'sourcePath', 'version'].join(
      ',',
    )
  )
    fail('backup config has unexpected or missing keys');
  if (value.kind !== 'insights-promotion-backup-config' || value.version !== 1)
    fail('backup config kind or version is invalid');
  if (
    !Number.isInteger(value.retentionDays) ||
    (value.retentionDays as number) < 1 ||
    (value.retentionDays as number) > 3650
  )
    fail('retentionDays must be an integer from 1 to 3650');
  return {
    kind: 'insights-promotion-backup-config',
    version: 1,
    sourcePath: absolutePath(value.sourcePath, 'sourcePath'),
    backupDirectory: absolutePath(value.backupDirectory, 'backupDirectory'),
    retentionDays: value.retentionDays as number,
  };
}

function readProtectedConfig(path: string): PromotionBackupRunConfig {
  const target = absolutePath(path, 'configPath');
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) fail('backup config does not exist');
  if (stat.isSymbolicLink() || !stat.isFile())
    fail('backup config must be a regular file, not a symlink');
  if ((stat.mode & 0o077) !== 0)
    fail('backup config must be owner-only (0600 or stricter)');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown;
  } catch {
    fail('backup config must contain valid JSON');
  }
  return parseConfig(parsed);
}

function backupName(now: Date): string {
  const compact = now.toISOString().replace(/[-:.]/g, '').replace(/Z$/, '');
  return `promotion-${compact}.sqlite`;
}

function regularBackupNames(directory: string): string[] {
  const names = readdirSync(directory, { withFileTypes: true });
  return names
    .filter(
      (entry) =>
        entry.name.startsWith('promotion-') &&
        /^promotion-\d{8}T\d{9}\.sqlite$/.test(entry.name) &&
        entry.isFile(),
    )
    .map((entry) => entry.name)
    .sort();
}

export interface PromotionBackupRunResult {
  readonly sourcePath: string;
  readonly backupDirectory: string;
  readonly outputPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly schemaVersion: number;
  readonly removed: string[];
}

/**
 * Create one scheduled backup and prune only matching regular backup files
 * older than the retention window. Tests use an explicit `now`; production reads
 * the system clock once at invocation.
 */
export function runPromotionBackup(
  configPath: string,
  now: Date = new Date(),
): PromotionBackupRunResult {
  const config = readProtectedConfig(configPath);
  const directoryStat = lstatSync(config.backupDirectory, {
    throwIfNoEntry: false,
  });
  if (
    directoryStat === undefined ||
    directoryStat.isSymbolicLink() ||
    !directoryStat.isDirectory()
  )
    fail('backupDirectory must be an existing real directory');
  const outputPath = join(config.backupDirectory, backupName(now));
  const backup = createPromotionBackup({
    sourcePath: config.sourcePath,
    outputPath,
  });
  chmodSync(outputPath, 0o600);

  const cutoff = now.getTime() - config.retentionDays * 86_400_000;
  const removed: string[] = [];
  for (const name of regularBackupNames(config.backupDirectory)) {
    const path = join(config.backupDirectory, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (
      stat === undefined ||
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.mtimeMs >= cutoff ||
      path === outputPath
    )
      continue;
    unlinkSync(path);
    removed.push(name);
  }
  return {
    sourcePath: config.sourcePath,
    backupDirectory: config.backupDirectory,
    outputPath,
    sha256: backup.sha256,
    bytes: backup.bytes,
    schemaVersion: backup.schemaVersion,
    removed,
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== '--config')
      fail('usage: promotion-backup-run.ts --config <absolute-path>');
    console.log(JSON.stringify(runPromotionBackup(args[1]!), null, 2));
  } catch (error) {
    if (error instanceof PromotionBackupError) {
      console.error(`${error.code}: ${error.message}`);
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exitCode = 1;
  }
}
