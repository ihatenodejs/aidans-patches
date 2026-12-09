import type { APIRoute } from 'astro';
import { buildInsightsJson } from '../data/insights';
import { loadPublicInsightsView } from '../data/insights-public';
import { getApps, getPatches } from '../data/repo';

export const prerender = true;

export const GET: APIRoute = () => {
  const view = loadPublicInsightsView({
    apps: getApps(),
    patches: getPatches(),
  });
  const body = view === null ? null : buildInsightsJson(view);
  if (body === null) {
    const code =
      view === null || view.status === 'available'
        ? 'not-published'
        : view.code;
    return new Response(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'insights-public-research-download-unavailable',
          status: 'unavailable',
          code,
          reason:
            code === 'not-published'
              ? 'No sanitized public research export is published for this build.'
              : 'The published research export did not pass site validation.',
        },
        null,
        2,
      )}\n`,
      {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      },
    );
  }
  return new Response(body, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition':
        'attachment; filename="insights-public-research.json"',
    },
  });
};
