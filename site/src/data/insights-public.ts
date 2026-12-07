import { readFileSync, statSync } from 'node:fs';
import {
  buildInsightsView,
  type InsightsMetadata,
  type InsightsView,
} from './insights';

/**
 * Optional, already-sanitized public research export. The producer, reviewer
 * authentication and redaction gates live outside the site; this file is only
 * read when the publication boundary has written it. Absence means "not
 * published", never "no observations exist".
 */
export const PUBLIC_INSIGHTS_EXPORT_FILE = new URL(
  './insights-public.json',
  import.meta.url,
);

interface PublicInsightsSource {
  readonly exists: boolean;
  readonly raw: unknown | null;
  readonly stamp: number;
}

const readCache = new Map<
  string,
  { readonly mtimeMs: number; readonly source: PublicInsightsSource }
>();

function readPublicInsightsSource(
  file: URL | string = PUBLIC_INSIGHTS_EXPORT_FILE,
): PublicInsightsSource {
  const path = file instanceof URL ? file.href : file;
  const stats = statSync(file, { throwIfNoEntry: false });
  if (stats === undefined) return { exists: false, raw: null, stamp: 0 };
  const cached = readCache.get(path);
  if (cached !== undefined && cached.mtimeMs === stats.mtimeMs) {
    return cached.source;
  }
  let raw: unknown | null = null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    // An existing but unreadable export is a validation failure, not absence.
    raw = null;
  }
  const source: PublicInsightsSource = {
    exists: true,
    raw,
    stamp: stats.mtimeMs,
  };
  readCache.set(path, { mtimeMs: stats.mtimeMs, source });
  return source;
}

let cachedView:
  | {
      readonly appCatalog: InsightsMetadata['apps'];
      readonly patchCatalog: InsightsMetadata['patches'];
      readonly path: string;
      readonly stamp: number;
      readonly view: InsightsView;
    }
  | undefined;

/**
 * Builds the plan 13 typed view from the optional public export. Returns null
 * only when no export has been published for this build; invalid, unbound or
 * unsafe exports become an explicit unavailable view.
 */
export function loadPublicInsightsView(
  metadata: InsightsMetadata,
  file: URL | string = PUBLIC_INSIGHTS_EXPORT_FILE,
): InsightsView | null {
  const path = file instanceof URL ? file.href : file;
  const source = readPublicInsightsSource(file);
  if (!source.exists) return null;

  if (
    cachedView !== undefined &&
    cachedView.appCatalog === metadata.apps &&
    cachedView.patchCatalog === metadata.patches &&
    cachedView.path === path &&
    cachedView.stamp === source.stamp
  ) {
    return cachedView.view;
  }

  const view = buildInsightsView(source.raw, metadata);
  cachedView = {
    appCatalog: metadata.apps,
    patchCatalog: metadata.patches,
    path,
    stamp: source.stamp,
    view,
  };
  return view;
}
