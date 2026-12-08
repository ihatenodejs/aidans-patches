import type { APIRoute } from 'astro';
import { buildInsightsCsv } from '../data/insights';
import { loadPublicInsightsView } from '../data/insights-public';
import { getApps, getPatches } from '../data/repo';

export const prerender = true;

export const GET: APIRoute = () => {
  const view = loadPublicInsightsView({
    apps: getApps(),
    patches: getPatches(),
  });
  const body = view === null ? null : buildInsightsCsv(view);
  if (body === null) {
    const code =
      view === null || view.status === 'available'
        ? 'not-published'
        : view.code;
    return new Response(`# No accepted public research download: ${code}.\n`, {
      status: 404,
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    });
  }
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition':
        'attachment; filename="insights-public-research.csv"',
    },
  });
};
