import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { syncPatchRequestApps } from './sync-issue-templates';

const template = fs.readFileSync(
  '.github/ISSUE_TEMPLATE/patch_request.yml',
  'utf8',
);
const app = { name: "O'Brien: App", packageName: 'com.example.app' };

test('checked-in form matches the published catalog', () => {
  const catalog: unknown = JSON.parse(
    fs.readFileSync('patches-list.json', 'utf8'),
  );
  expect(syncPatchRequestApps(template, catalog)).toBe(template);
});

test('regenerates app choices, escapes YAML and removes obsolete apps', () => {
  const catalog = {
    apps: [app, { name: 'Another', packageName: 'com.example.other' }],
  };
  const result = syncPatchRequestApps(template, catalog);
  expect(result).toContain("- 'O''Brien: App (com.example.app)'");
  expect(result.indexOf('Another (com.example.other)')).toBeLessThan(
    result.indexOf("O''Brien: App"),
  );
  expect(result).not.toContain('Sezzle (com.sezzle.sezzlemobile)');
  expect(result).toContain('id: motivation');
  expect(syncPatchRequestApps(result, catalog)).toBe(result);
});

test('rejects malformed and ambiguous catalogs and missing dropdowns', () => {
  expect(() => syncPatchRequestApps(template, { apps: [] })).toThrow();
  expect(() => syncPatchRequestApps(template, { apps: [app, app] })).toThrow();
  expect(() =>
    syncPatchRequestApps(template, { apps: [{ ...app, name: 'bad\nname' }] }),
  ).toThrow();
  expect(() =>
    syncPatchRequestApps('not a template', { apps: [app] }),
  ).toThrow();
});
