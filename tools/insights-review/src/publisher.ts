// Publisher: the only code path that writes canonical dataset documents.
//
// Guarantees:
//   - every document path is dataset-relative, exact, JSON, and explicitly
//     allowlisted by `config.apply.allowedPaths`;
//   - every document carries the expected base fingerprint and the batch is
//     rejected before any write if any fingerprint does not match;
//   - dry runs compute the same plan and write nothing (not even temp files);
//   - real application copies the dataset into an isolated staging tree,
//     writes there, then renames each file into place (atomic per document);
//   - draft publishing writes exactly one operator-supplied path and never
//     opens Git, the network, or an auto-merge path.

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  assertDatasetRelativePath,
  assertNoSymlinkComponents,
  assertSha256Hex,
  isPlainObject,
  resolveDatasetPath,
  sha256Hex,
} from './paths';

export interface ApplyDocument {
  /** Dataset-relative path, e.g. `apps/com.example/1.0/observations.json`. */
  path: string;
  /** Expected sha256 of the current bytes; null means the file must not exist. */
  baseSha256: string | null;
  /** Full canonical document content. */
  document: unknown;
}

export interface ApplyManifest {
  schemaVersion: 1;
  documents: ApplyDocument[];
}

export type ApplyChangeStatus = 'create' | 'update' | 'unchanged';

export interface ApplyChange {
  path: string;
  status: ApplyChangeStatus;
  baseSha256: string | null;
  nextSha256: string;
  previousBytes: number;
  nextBytes: number;
}

export interface ApplyResult {
  dryRun: boolean;
  datasetPath: string;
  changes: ApplyChange[];
  applied: string[];
  skipped: string[];
}

export interface DraftReportWrite {
  path: string;
  sha256: string;
  bytes: number;
}

/**
 * Canonical JSON: sorted keys (UTF-8 byte order), two-space indent, trailing
 * newline. Matches the dataset storage convention without importing the
 * repository's scripts/ workspace (this package stays installable alone).
 */
export function canonicalJson(value: unknown): string {
  const active = new Set<object>();
  function render(item: unknown, depth: number): string {
    if (item === null) return 'null';
    if (typeof item === 'string') {
      if (!item.isWellFormed())
        throw new Error('Canonical JSON cannot encode an unpaired surrogate');
      return JSON.stringify(item);
    }
    if (typeof item === 'boolean') return String(item);
    if (typeof item === 'number') {
      if (!Number.isFinite(item) || Object.is(item, -0)) {
        throw new Error('Canonical JSON requires finite, lossless numbers');
      }
      return JSON.stringify(item);
    }
    if (typeof item !== 'object')
      throw new Error(
        `Canonical JSON accepts JSON values only: ${typeof item}`,
      );
    if (active.has(item))
      throw new Error('Canonical JSON cannot encode cycles');
    active.add(item);
    try {
      const indent = '  '.repeat(depth);
      const childIndent = '  '.repeat(depth + 1);
      if (Array.isArray(item)) {
        const values: string[] = [];
        for (let index = 0; index < item.length; index++) {
          if (!Object.hasOwn(item, index))
            throw new Error('Canonical JSON cannot encode sparse arrays');
          values.push(render(item[index], depth + 1));
        }
        return values.length
          ? `[\n${childIndent}${values.join(`,\n${childIndent}`)}\n${indent}]`
          : '[]';
      }
      if (
        Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null
      ) {
        throw new Error('Canonical JSON requires plain objects');
      }
      const keys = Object.keys(item).sort((a, b) =>
        Buffer.compare(Buffer.from(a), Buffer.from(b)),
      );
      const entries = keys.map((key) => {
        if (!key.isWellFormed())
          throw new Error(
            'Canonical JSON cannot encode an unpaired surrogate key',
          );
        return `${JSON.stringify(key)}: ${render((item as Record<string, unknown>)[key], depth + 1)}`;
      });
      return entries.length
        ? `{\n${childIndent}${entries.join(`,\n${childIndent}`)}\n${indent}}`
        : '{}';
    } finally {
      active.delete(item);
    }
  }
  return `${render(value, 0)}\n`;
}

/**
 * Fields the dataset validator treats as unordered sets. Must mirror
 * `scripts/insights/validate.ts`'s `orderedSets` list.
 */
const SET_ARRAY_FIELDS: Readonly<Record<string, true>> = {
  aliases: true,
  officialLinks: true,
  corporateRelationships: true,
  signatureDigests: true,
  evidence: true,
  supersedes: true,
  unresolved: true,
  appliesToVersions: true,
  targetedCategories: true,
  historicalAliases: true,
};

/**
 * Sort every set-array nested anywhere in a document by its canonical JSON,
 * exactly as the validator requires. Other arrays keep their order. Mutates in
 * place and returns the same value.
 */
export function canonicalizeSetArrays(value: unknown): unknown {
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const entry of item) visit(entry);
      return;
    }
    if (!isPlainObject(item)) return;
    for (const [key, child] of Object.entries(item)) {
      if (
        SET_ARRAY_FIELDS[key] === true &&
        Array.isArray(child) &&
        child.length > 1
      ) {
        const decorated = child.map((entry) => ({
          entry,
          key: canonicalJson(entry),
        }));
        decorated.sort((left, right) =>
          Buffer.compare(Buffer.from(left.key), Buffer.from(right.key)),
        );
        for (let index = 0; index < decorated.length; index++)
          child[index] = decorated[index]!.entry;
      }
      visit(child);
    }
  };
  visit(value);
  return value;
}

/**
 * RFC 8785 fingerprint, byte-compatible with `scripts/insights/canonical.ts`.
 * Kept local so this package stays installable without the repository scripts.
 */
function fingerprint(value: unknown): string {
  canonicalJson(value);
  function jcs(item: unknown): string {
    if (item === null || typeof item !== 'object') return JSON.stringify(item);
    if (Array.isArray(item)) return `[${item.map(jcs).join(',')}]`;
    const object = item as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${jcs(object[key])}`)
      .join(',')}}`;
  }
  return createHash('sha256').update(jcs(value), 'utf8').digest('hex');
}

/**
 * Encode the package segment exactly as `scripts/insights/ids.ts` does, so an
 * apply never writes an ID the dataset validator would reject.
 */
function canonicalPackageSlug(packageName: unknown): string {
  if (
    typeof packageName !== 'string' ||
    packageName.length > 255 ||
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+(?![\s\S])/.test(
      packageName,
    )
  ) {
    throw new Error('Invalid Android package name');
  }
  return packageName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Encode the version segment exactly as `scripts/insights/ids.ts` does: dots,
 * underscores, tildes, and hyphens survive; other characters become hyphens.
 */
function canonicalVersionSlug(versionName: unknown): string {
  if (
    typeof versionName !== 'string' ||
    versionName.length === 0 ||
    versionName.length > 200 ||
    !/\S/u.test(versionName)
  ) {
    throw new Error('Invalid version name');
  }
  if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/u.test(versionName)) {
    throw new Error('Version name contains a traversal component');
  }
  const slug =
    versionName
      .replace(/[^A-Za-z0-9._~-]/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'unknown';
  if (slug === '.' || slug === '..') throw new Error('Reserved version slug');
  return slug === 'coverage.json' || slug === 'coverage-candidates.json'
    ? `~${slug}`
    : slug;
}

/** The validator's canonical sequence rule: 3+ digits, no excess zeros. */
function canonicalSequence(sequence: string): boolean {
  return sequence === (sequence.replace(/^0+/, '') || '0').padStart(3, '0');
}

/**
 * Separator-insensitive form used only to prove an old ID still names this
 * document's package and version. Path-style dashes and dotted versions
 * collapse to the same value.
 */
function idBaseShape(base: string): string {
  return base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Rewrite every observation ID to the validator's canonical
 * `obs-<package-slug>-<version-slug>-<sequence>` form and follow those IDs
 * through record references and content fingerprints. IDs already canonical
 * are left byte-identical.
 *
 * Mutates in place and returns the same value. Fails closed on duplicate or
 * noncanonical IDs, on IDs that do not name this document's package/version,
 * and on broken decision chains.
 */
export function canonicalizeObservationIds(value: unknown): unknown {
  if (
    !isPlainObject(value) ||
    value.documentType !== 'observations' ||
    !Array.isArray(value.observations)
  ) {
    return value;
  }
  const packageName = value.packageName;
  const versionName = value.versionName;
  if (typeof packageName !== 'string' || typeof versionName !== 'string') {
    return value;
  }
  const canonicalBase = `obs-${canonicalPackageSlug(packageName)}-${canonicalVersionSlug(versionName)}`;
  const canonicalPrefix = `${canonicalBase}-`;
  const expectedShape = idBaseShape(canonicalBase);

  const observations = value.observations as unknown[];
  const remap = new Map<string, string>();
  const usedIds = new Set<string>();
  for (const entry of observations) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string') continue;
    const match = /^(obs-.+)-([0-9]{3,})$/.exec(entry.id);
    if (match === null) {
      throw new Error(`observation ID has no numeric sequence: ${entry.id}`);
    }
    const base = match[1]!;
    const sequence = match[2]!;
    if (!canonicalSequence(sequence)) {
      throw new Error(
        `observation ID uses a noncanonical sequence: ${entry.id}`,
      );
    }
    if (idBaseShape(base) !== expectedShape) {
      throw new Error(
        `observation ID does not match package and version: ${entry.id}`,
      );
    }
    const next = `${canonicalPrefix}${sequence}`;
    if (usedIds.has(next)) {
      throw new Error(`duplicate canonical observation ID: ${next}`);
    }
    usedIds.add(next);
    remap.set(entry.id, next);
  }

  const observationByNewId = new Map<string, Record<string, unknown>>();
  for (const entry of observations) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string') continue;
    const oldId = entry.id;
    const nextId = remap.get(oldId)!;
    entry.id = nextId;
    let changed = nextId !== oldId;
    const supersedes = entry.supersedes;
    if (Array.isArray(supersedes)) {
      const rewritten = supersedes.map((reference) =>
        typeof reference === 'string'
          ? (remap.get(reference) ?? reference)
          : reference,
      );
      if (
        rewritten.some((reference, index) => reference !== supersedes[index])
      ) {
        entry.supersedes = rewritten;
        changed = true;
      }
    }
    if (changed) {
      const { scopeFingerprint: _ignored, ...content } = entry;
      // The apply pipeline sorts set arrays after this step; sort them here
      // first so the new fingerprint matches the bytes the validator sees.
      canonicalizeSetArrays(content);
      entry.scopeFingerprint = fingerprint(content);
    }
    observationByNewId.set(nextId, entry);
  }

  const decisions = value.decisions;
  if (!Array.isArray(decisions)) return value;
  const decisionByOldId = new Map<string, Record<string, unknown>>();
  for (const decision of decisions) {
    if (isPlainObject(decision) && typeof decision.id === 'string') {
      decisionByOldId.set(decision.id, decision);
    }
  }
  const resolved = new Map<string, string>();
  const resolving = new Set<string>();
  const resolveDecision = (decision: Record<string, unknown>): string => {
    const oldId = decision.id as string;
    const memo = resolved.get(oldId);
    if (memo !== undefined) return memo;
    if (resolving.has(oldId)) {
      throw new Error('cyclic observation decision chain');
    }
    resolving.add(oldId);
    let changed = false;
    if (typeof decision.recordId === 'string') {
      const mapped = remap.get(decision.recordId);
      if (mapped !== undefined && mapped !== decision.recordId) {
        decision.recordId = mapped;
        changed = true;
      }
      if (typeof decision.recordId === 'string') {
        const target = observationByNewId.get(decision.recordId);
        if (
          target !== undefined &&
          typeof target.scopeFingerprint === 'string' &&
          decision.scopeFingerprint !== target.scopeFingerprint
        ) {
          decision.scopeFingerprint = target.scopeFingerprint;
          changed = true;
        }
      }
    }
    if (typeof decision.previousDecision === 'string') {
      const previous = decisionByOldId.get(decision.previousDecision);
      if (previous !== undefined) {
        const previousId = resolveDecision(previous);
        if (previousId !== decision.previousDecision) {
          decision.previousDecision = previousId;
          changed = true;
        }
      }
    }
    let nextId = oldId;
    if (changed) {
      const { id: _discarded, ...content } = decision;
      nextId = fingerprint(content);
      decision.id = nextId;
    }
    resolving.delete(oldId);
    resolved.set(oldId, nextId);
    return nextId;
  };
  const decisionIds = new Set<string>();
  for (const decision of decisions) {
    if (!isPlainObject(decision) || typeof decision.id !== 'string') continue;
    const id = resolveDecision(decision);
    if (decisionIds.has(id)) {
      throw new Error(`duplicate observation decision ID: ${id}`);
    }
    decisionIds.add(id);
  }
  return value;
}

/**
 * Parse an operator-supplied apply manifest. Unknown root fields are rejected
 * so a credential or arbitrary write option can never ride along.
 */
export function parseApplyManifest(input: unknown): ApplyManifest {
  if (!isPlainObject(input))
    throw new Error('apply results must be a JSON object');
  const keys = Object.keys(input);
  for (const key of keys) {
    if (key !== 'schemaVersion' && key !== 'documents') {
      throw new Error(`apply results have unknown field '${key}'`);
    }
  }
  if (input.schemaVersion !== 1)
    throw new Error('apply results schemaVersion must be 1');
  if (!Array.isArray(input.documents) || input.documents.length === 0) {
    throw new Error('apply results documents must be a non-empty array');
  }
  const seen = new Set<string>();
  const documents: ApplyDocument[] = input.documents.map((raw, index) => {
    const label = `documents[${index}]`;
    if (!isPlainObject(raw)) throw new Error(`${label} must be an object`);
    for (const key of Object.keys(raw)) {
      if (key !== 'path' && key !== 'baseSha256' && key !== 'document') {
        throw new Error(`${label} has unknown field '${key}'`);
      }
    }
    if (!Object.hasOwn(raw, 'path'))
      throw new Error(`${label}.path is required`);
    if (!Object.hasOwn(raw, 'baseSha256'))
      throw new Error(`${label}.baseSha256 is required`);
    if (!Object.hasOwn(raw, 'document'))
      throw new Error(`${label}.document is required`);
    const path = assertDatasetRelativePath(raw.path, `${label}.path`);
    if (!path.endsWith('.json'))
      throw new Error(`${label}.path must name a JSON file`);
    if (seen.has(path)) throw new Error(`${label}.path duplicates ${path}`);
    seen.add(path);
    const base = raw.baseSha256;
    const baseSha256 =
      base === null ? null : assertSha256Hex(base, `${label}.baseSha256`);
    if (!isPlainObject(raw.document) && !Array.isArray(raw.document)) {
      throw new Error(`${label}.document must be a JSON object or array`);
    }
    return { path, baseSha256, document: raw.document };
  });
  return { schemaVersion: 1, documents };
}

function readFingerprint(
  path: string,
): { sha256: string; bytes: number } | null {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isSymbolicLink())
    throw new Error(`refusing to read symlink target: ${path}`);
  if (!stat.isFile()) throw new Error(`expected a regular file: ${path}`);
  const bytes = readFileSync(path);
  return { sha256: sha256Hex(bytes), bytes: bytes.byteLength };
}

function assertAllowedPath(
  path: string,
  allowedPaths: readonly string[],
): void {
  if (!allowedPaths.includes(path)) {
    throw new Error(
      `path is not allowlisted by config.apply.allowedPaths: ${path}`,
    );
  }
}

function compareRelative(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** Directory containing the dataset (staging is created beside it, same fs). */
function stageRootFor(datasetPath: string): string {
  return dirname(resolve(datasetPath));
}

/**
 * Compute and optionally apply a batch of documents. Throws before any write
 * on path, allowlist, fingerprint, or serialization failures.
 */
export function applyDocuments(options: {
  datasetPath: string;
  documents: ApplyDocument[];
  allowedPaths: readonly string[];
  dryRun: boolean;
}): ApplyResult {
  const datasetRoot = resolve(options.datasetPath);
  const allowed = options.allowedPaths;
  const documents = [...options.documents].sort((a, b) =>
    compareRelative(a.path, b.path),
  );

  const seen = new Set<string>();
  for (const document of documents) {
    assertDatasetRelativePath(document.path);
    if (!document.path.endsWith('.json')) {
      throw new Error(
        `only JSON dataset documents can be applied: ${document.path}`,
      );
    }
    if (seen.has(document.path))
      throw new Error(`duplicate apply path: ${document.path}`);
    seen.add(document.path);
    assertAllowedPath(document.path, allowed);
  }

  let rootStat;
  try {
    rootStat = lstatSync(datasetRoot);
  } catch {
    throw new Error(`dataset path does not exist: ${datasetRoot}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`dataset path must be a real directory: ${datasetRoot}`);
  }

  // Preflight every base fingerprint before materializing anything.
  const changes: ApplyChange[] = [];
  const staged = new Map<string, string>();
  const mismatches: string[] = [];
  for (const document of documents) {
    const target = resolveDatasetPath(datasetRoot, document.path);
    assertNoSymlinkComponents(datasetRoot, document.path);
    const current = readFingerprint(target);
    const actualBase = current?.sha256 ?? null;
    if (actualBase !== document.baseSha256) {
      mismatches.push(
        `${document.path}: expected base ${document.baseSha256 ?? 'absent'}, found ${actualBase ?? 'absent'}`,
      );
      continue;
    }
    const bytes = canonicalJson(document.document);
    const nextSha256 = sha256Hex(bytes);
    const unchanged = current !== null && current.sha256 === nextSha256;
    changes.push({
      path: document.path,
      status: unchanged ? 'unchanged' : current === null ? 'create' : 'update',
      baseSha256: document.baseSha256,
      nextSha256,
      previousBytes: current?.bytes ?? 0,
      nextBytes: Buffer.byteLength(bytes, 'utf8'),
    });
    if (!unchanged) staged.set(document.path, bytes);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `base fingerprint mismatch; no documents applied:\n${mismatches.join('\n')}`,
    );
  }

  const applied: string[] = [];
  const skipped = changes
    .filter((change) => change.status === 'unchanged')
    .map((change) => change.path);
  if (options.dryRun || staged.size === 0) {
    return {
      dryRun: options.dryRun,
      datasetPath: datasetRoot,
      changes,
      applied,
      skipped,
    };
  }

  // Isolated staging tree: copy the canonical dataset, write changed documents
  // there, then rename each staged file into place. No canonical file is ever
  // opened for writing directly.
  const stageParent = stageRootFor(datasetRoot);
  const stage = mkdtempSync(join(stageParent, '.insights-review-apply-'));
  try {
    const stageDataset = join(stage, 'dataset');
    cpSync(datasetRoot, stageDataset, {
      recursive: true,
      dereference: false,
      errorOnExist: false,
    });
    for (const [relativePath, bytes] of staged) {
      const stageFile = resolveDatasetPath(stageDataset, relativePath);
      mkdirSync(dirname(stageFile), { recursive: true });
      writeFileSync(stageFile, bytes, { encoding: 'utf8', mode: 0o644 });
      chmodSync(stageFile, 0o644);
    }
    // Recheck the canonical fingerprints immediately before the renames; a
    // concurrent writer invalidates the whole batch rather than overwriting it.
    for (const document of documents) {
      if (!staged.has(document.path)) continue;
      const current = readFingerprint(
        resolveDatasetPath(datasetRoot, document.path),
      );
      if ((current?.sha256 ?? null) !== document.baseSha256) {
        throw new Error(
          `base fingerprint changed while staging; aborted: ${document.path}`,
        );
      }
    }
    for (const relativePath of [...staged.keys()].sort(compareRelative)) {
      const target = resolveDatasetPath(datasetRoot, relativePath);
      assertNoSymlinkComponents(datasetRoot, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      renameSync(resolveDatasetPath(stageDataset, relativePath), target);
      applied.push(relativePath);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { dryRun: false, datasetPath: datasetRoot, changes, applied, skipped };
}

/**
 * Write one draft report to exactly the operator-provided path. Draft output is
 * never placed inside the canonical dataset or next to the SQLite state, and
 * no Git or network operation is performed.
 */
export function writeDraftReport(options: {
  outputPath: string;
  report: unknown;
  forbiddenRoots?: readonly string[];
}): DraftReportWrite {
  if (
    typeof options.outputPath !== 'string' ||
    options.outputPath.length === 0
  ) {
    throw new Error('draft output path must be a non-empty path');
  }
  if (options.outputPath.includes('\0'))
    throw new Error('draft output path must not contain NUL');
  if (options.outputPath.endsWith('/'))
    throw new Error('draft output path must name a file');
  const output = resolve(options.outputPath);
  const roots = (options.forbiddenRoots ?? [])
    .filter((root) => root.length > 0)
    .map((root) => resolve(root));
  for (const root of roots) {
    const rel = relative(root, output);
    if (
      rel === '' ||
      (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
    ) {
      throw new Error(
        `draft output must not be inside the canonical dataset or state path: ${output}`,
      );
    }
  }
  const parent = dirname(output);
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch {
    throw new Error(`draft output directory does not exist: ${parent}`);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(
      `draft output directory must be a real directory: ${parent}`,
    );
  }
  try {
    if (lstatSync(output).isSymbolicLink())
      throw new Error(`refusing to write draft through symlink: ${output}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const bytes = canonicalJson(options.report);
  const temp = join(parent, `.${process.pid}.${randomUUID()}.draft.tmp`);
  try {
    writeFileSync(temp, bytes, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    renameSync(temp, output);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return {
    path: output,
    sha256: sha256Hex(bytes),
    bytes: Buffer.byteLength(bytes, 'utf8'),
  };
}

/** Exposed for commands that need to inspect a draft file without writing it. */
export function readJsonFile(path: string): unknown {
  if (!existsSync(path)) throw new Error(`file does not exist: ${path}`);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON in ${path}: ${(error as Error).message}`);
  }
}

/**
 * Compact canonical JSON matching `apk-lab`'s `canonical_json` byte contract:
 * sorted keys, no whitespace, and every character outside printable ASCII
 * escaped as lowercase `\uXXXX` (surrogate pairs above U+FFFF). Evidence
 * digests are computed by the Rust tool, so this encoder must produce the same
 * bytes rather than the pretty form used for review artifacts.
 */
/** Unicode code-point order, matching Rust's byte order (not JS UTF-16 sort). */
function compareCodePointKeys(left: string, right: string): number {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0)!);
  const rightPoints = Array.from(right, (character) =>
    character.codePointAt(0)!,
  );
  for (
    let index = 0;
    index < Math.min(leftPoints.length, rightPoints.length);
    index += 1
  ) {
    if (leftPoints[index] !== rightPoints[index]) {
      return leftPoints[index]! - rightPoints[index]!;
    }
  }
  return leftPoints.length - rightPoints.length;
}

export function compactCanonicalJson(value: unknown): string {
  const encodeString = (text: string): string => {
    let out = '"';
    for (const character of text) {
      const code = character.codePointAt(0)!;
      if (character === '"') out += '\\"';
      else if (character === '\\') out += '\\\\';
      else if (character === '\b') out += '\\b';
      else if (character === '\f') out += '\\f';
      else if (character === '\n') out += '\\n';
      else if (character === '\r') out += '\\r';
      else if (character === '\t') out += '\\t';
      else if (code < 0x20 || code >= 0x7f) {
        if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
        else {
          const scrambled = code - 0x10000;
          const high = 0xd800 + (scrambled >> 10);
          const low = 0xdc00 + (scrambled & 0x3ff);
          out += `\\u${high.toString(16).padStart(4, '0')}\\u${low
            .toString(16)
            .padStart(4, '0')}`;
        }
      } else out += character;
    }
    return `${out}"`;
  };

  const render = (item: unknown): string => {
    if (item === null) return 'null';
    if (typeof item === 'boolean') return String(item);
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        throw new Error('Canonical JSON requires finite numbers');
      }
      if (Number.isInteger(item) && !Number.isSafeInteger(item)) {
        // Beyond 2^53 a JS number is not an exact integer token, so no digest
        // can be recomputed honestly. Callers fail closed instead of hashing a
        // silently rounded value; apk-lab evidence fields never exceed this.
        throw new Error('Canonical JSON cannot encode an inexact integer');
      }
      return Number.isInteger(item) ? String(item) : JSON.stringify(item);
    }
    if (typeof item === 'string') return encodeString(item);
    if (Array.isArray(item)) return `[${item.map(render).join(',')}]`;
    if (typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record).sort(compareCodePointKeys);
      return `{${keys
        .map((key) => `${encodeString(key)}:${render(record[key])}`)
        .join(',')}}`;
    }
    throw new Error(`Canonical JSON accepts JSON values only: ${typeof item}`);
  };

  return render(value);
}
