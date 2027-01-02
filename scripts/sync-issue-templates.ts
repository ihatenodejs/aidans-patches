import * as fs from 'node:fs';

const templatePath = '.github/ISSUE_TEMPLATE/patch_request.yml';
const catalogPath = 'patches-list.json';
const start = '      options:\n';
const end = '    validations:\n';
const fallback = 'Other (not listed above; must be already supported)';

function yamlChoice(value: string): string {
  // Always quote dynamic catalog data, including apostrophes and YAML punctuation.
  return `        - '${value.replaceAll("'", "''")}'\n`;
}

export function syncPatchRequestApps(
  template: string,
  catalog: unknown,
): string {
  if (
    typeof catalog !== 'object' ||
    catalog === null ||
    !('apps' in catalog) ||
    !Array.isArray(catalog.apps) ||
    catalog.apps.length === 0
  ) {
    throw new Error('Expected a nonempty apps array in patches-list.json');
  }
  const packages = new Set<string>();
  const choices: string[] = [];
  for (const app of catalog.apps) {
    if (
      typeof app?.name !== 'string' ||
      !app.name.trim() ||
      [...app.name].some((char) => char.charCodeAt(0) < 32) ||
      typeof app.packageName !== 'string' ||
      !/^[a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w]*)+$/u.test(app.packageName)
    ) {
      throw new Error('Invalid app name or package ID');
    }
    if (packages.has(app.packageName)) {
      throw new Error(`Duplicate package ID: ${app.packageName}`);
    }
    packages.add(app.packageName);
    choices.push(`${app.name} (${app.packageName})`);
  }
  choices.sort((a, b) => a.localeCompare(b, 'en'));
  const appField = template.indexOf('    id: app\n');
  const optionsStart = template.indexOf(start, appField);
  const optionsEnd = template.indexOf(end, optionsStart);
  if (
    appField === -1 ||
    optionsStart === -1 ||
    optionsEnd === -1 ||
    template.slice(appField, optionsStart).includes('  - type:')
  ) {
    throw new Error('Missing app dropdown options block in patch request form');
  }
  return (
    template.slice(0, optionsStart + start.length) +
    [...choices, fallback].map(yamlChoice).join('') +
    template.slice(optionsEnd)
  );
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--check')) {
    throw new Error('Usage: bun scripts/sync-issue-templates.ts [--check]');
  }
  const original = fs.readFileSync(templatePath, 'utf8');
  const catalog: unknown = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const updated = syncPatchRequestApps(original, catalog);
  if (updated !== original) {
    if (argv[0] === '--check') {
      console.error(
        'Patch request dropdown is stale. Run bun scripts/sync-issue-templates.ts.',
      );
      process.exitCode = 1;
    } else {
      fs.writeFileSync(templatePath, updated, 'utf8');
    }
  }
}
