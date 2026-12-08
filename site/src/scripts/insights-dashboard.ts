import {
  type AtlasFilterState,
  type CompareEntry,
  matchesAtlasFilters,
} from '../data/insights-dashboard';
import {
  type DashboardCompareState,
  type DashboardMatrixState,
  type DashboardUrlOptions,
  type DashboardUrlState,
  type MatrixSort,
  type SimulatorGroup,
  type SimulatorRegistry,
  type SimulatorStateCounts,
  type VersionSnapshot,
  diffVersionSnapshots,
  parseDashboardUrlState,
  summarizeSimulatorGroups,
  toDashboardSearch,
  versionTransitionDescription,
  versionTransitionLabel,
} from '../data/insights-advanced';
import { categoryLabel, coverageLabel, presenceLabel } from '../data/app-xray';
import type { OptionValue } from '../data/option-predicate';

interface ComparePayload {
  readonly denominator: number;
  readonly entries: readonly CompareEntry[];
}

interface SimulatorPayload {
  readonly registry: SimulatorRegistry;
  readonly groups: readonly SimulatorGroup[];
}

function readAtlasFilters(panel: HTMLElement): AtlasFilterState {
  const filters: {
    -readonly [K in keyof AtlasFilterState]: string;
  } = {
    category: 'all',
    party: 'all',
    app: 'all',
    version: 'all',
    coverage: 'all',
    evidence: 'all',
  };
  for (const select of panel.querySelectorAll<HTMLSelectElement>(
    '[data-insights-filter]',
  )) {
    const key = select.dataset.insightsFilter as
      keyof AtlasFilterState | undefined;
    if (key !== undefined && key in filters) filters[key] = select.value;
  }
  return filters;
}

function applyAtlasFilters(panel: HTMLElement): void {
  const filters = readAtlasFilters(panel);
  const rows = [
    ...panel.querySelectorAll<HTMLTableRowElement>('[data-insights-atlas-row]'),
  ];
  let visible = 0;
  for (const row of rows) {
    const dataset = row.dataset;
    const matches = matchesAtlasFilters(
      {
        category: dataset.category ?? '',
        party: dataset.party ?? '',
        app: dataset.app ?? '',
        version: dataset.version ?? '',
        coverage: dataset.coverage ?? '',
        evidence: dataset.evidence ?? '',
      },
      filters,
    );
    row.hidden = !matches;
    if (matches) visible += 1;
  }
  const count = panel.querySelector<HTMLElement>('[data-insights-atlas-count]');
  if (count !== null)
    count.textContent = `Showing ${visible} of ${rows.length} accepted observation${rows.length === 1 ? '' : 's'}.`;
  const empty = panel.querySelector<HTMLElement>('[data-insights-atlas-empty]');
  if (empty !== null) empty.hidden = visible !== 0;
}

function sortMatrixRows(panel: HTMLElement, mode: string): void {
  const compare = (a: HTMLElement, b: HTMLElement): number => {
    if (mode === 'name')
      return (a.dataset.sortName ?? '').localeCompare(
        b.dataset.sortName ?? '',
        'en',
      );
    if (mode === 'implementations')
      return (
        Number(b.dataset.sortImplementations ?? 0) -
          Number(a.dataset.sortImplementations ?? 0) ||
        (a.dataset.sortName ?? '').localeCompare(b.dataset.sortName ?? '', 'en')
      );
    return (
      Number(b.dataset.sortObservations ?? 0) -
        Number(a.dataset.sortObservations ?? 0) ||
      (a.dataset.sortName ?? '').localeCompare(b.dataset.sortName ?? '', 'en')
    );
  };
  for (const selector of ['[data-matrix-row]', '[data-matrix-mobile-row]']) {
    const rows = [...panel.querySelectorAll<HTMLElement>(selector)];
    if (rows.length === 0) continue;
    const parent = rows[0]!.parentElement;
    if (parent === null) continue;
    for (const row of [...rows].sort(compare)) parent.appendChild(row);
  }
}

function applyMatrixControls(panel: HTMLElement): void {
  const appSelect = panel.querySelector<HTMLSelectElement>('[data-matrix-app]');
  const categorySelect = panel.querySelector<HTMLSelectElement>(
    '[data-matrix-category]',
  );
  const sortSelect =
    panel.querySelector<HTMLSelectElement>('[data-matrix-sort]');
  const app = appSelect?.value ?? 'all';
  const category = categorySelect?.value ?? 'all';

  const rows = [
    ...panel.querySelectorAll<HTMLElement>(
      '[data-matrix-row], [data-matrix-mobile-row]',
    ),
  ];
  let visibleRows = 0;
  for (const row of rows) {
    const matches = app === 'all' || row.dataset.app === app;
    row.hidden = !matches;
    if (matches && row.hasAttribute('data-matrix-row')) visibleRows += 1;
  }

  const columns = [
    ...panel.querySelectorAll<HTMLElement>(
      '[data-matrix-column], [data-matrix-cell], [data-matrix-footer], [data-matrix-mobile-item]',
    ),
  ];
  const seenColumns = new Set<string>();
  for (const column of columns) {
    const matches =
      category === 'all' || column.dataset.columnCategory === category;
    column.hidden = !matches;
    if (matches && column.hasAttribute('data-matrix-column')) {
      const key = column.dataset.columnKey;
      if (key !== undefined) seenColumns.add(key);
    }
  }
  const visibleColumns = seenColumns.size;

  const visibleTotals = new Map<string, number>();
  for (const row of rows) {
    if (!row.hasAttribute('data-matrix-row') || row.hidden) continue;
    for (const cell of row.querySelectorAll<HTMLElement>(
      '[data-matrix-cell]',
    )) {
      const key = cell.dataset.columnKey;
      if (key === undefined) continue;
      visibleTotals.set(
        key,
        (visibleTotals.get(key) ?? 0) +
          Number(cell.dataset.observations ?? '0'),
      );
    }
  }
  for (const footer of panel.querySelectorAll<HTMLElement>(
    '[data-matrix-footer]',
  )) {
    const key = footer.dataset.columnKey;
    if (key !== undefined)
      footer.textContent = String(visibleTotals.get(key) ?? 0);
  }

  const count = panel.querySelector<HTMLElement>('[data-matrix-count]');
  if (count !== null) {
    const totalRows = rows.filter((row) =>
      row.hasAttribute('data-matrix-row'),
    ).length;
    const totalColumns = new Set(
      columns
        .filter((column) => column.hasAttribute('data-matrix-column'))
        .map((column) => column.dataset.columnKey ?? ''),
    ).size;
    count.textContent = `Showing ${visibleRows} of ${totalRows} apps and ${visibleColumns} of ${totalColumns} implementation columns.`;
  }
  const empty = panel.querySelector<HTMLElement>('[data-matrix-empty]');
  if (empty !== null) empty.hidden = visibleRows !== 0 && visibleColumns !== 0;
  if (sortSelect !== null) sortMatrixRows(panel, sortSelect.value);
}

function readMatrixState(panel: HTMLElement): DashboardMatrixState {
  const app = panel.querySelector<HTMLSelectElement>('[data-matrix-app]');
  const category = panel.querySelector<HTMLSelectElement>(
    '[data-matrix-category]',
  );
  const sort = panel.querySelector<HTMLSelectElement>('[data-matrix-sort]');
  return {
    app: app?.value ?? 'all',
    category: category?.value ?? 'all',
    sort: (sort?.value ?? 'observations') as MatrixSort,
  };
}

function optionExists(
  select: HTMLSelectElement | null,
  value: string,
): boolean {
  return (
    select !== null &&
    [...select.options].some((option) => option.value === value)
  );
}

function applyMatrixState(
  panel: HTMLElement,
  state: DashboardMatrixState,
): void {
  const app = panel.querySelector<HTMLSelectElement>('[data-matrix-app]');
  const category = panel.querySelector<HTMLSelectElement>(
    '[data-matrix-category]',
  );
  const sort = panel.querySelector<HTMLSelectElement>('[data-matrix-sort]');
  if (app !== null)
    app.value = optionExists(app, state.app) ? state.app : 'all';
  if (category !== null)
    category.value = optionExists(category, state.category)
      ? state.category
      : 'all';
  if (sort !== null && optionExists(sort, state.sort)) sort.value = state.sort;
  applyMatrixControls(panel);
}

function initCompare(
  panel: HTMLElement,
  onChange?: () => void,
): (compare: DashboardCompareState | null) => void {
  const script = panel.querySelector<HTMLScriptElement>(
    '[data-insights-compare-data]',
  );
  const selects = [
    ...panel.querySelectorAll<HTMLSelectElement>('[data-compare-select]'),
  ];
  if (!script?.textContent || selects.length < 2) return () => undefined;
  let payload: ComparePayload;
  try {
    payload = JSON.parse(script.textContent) as ComparePayload;
  } catch {
    return () => undefined;
  }
  const byId = new Map(payload.entries.map((entry) => [entry.id, entry]));
  const initialPair = [selects[0]!.value, selects[1]!.value] as const;
  const fields: Record<string, keyof CompareEntry> = {
    name: 'name',
    provider: 'providerLabel',
    category: 'categoryLabel',
    party: 'partyLabel',
    apps: 'distinctApps',
    observations: 'observations',
    versions: 'versions',
    presence: 'presenceText',
    coverage: 'coverageText',
    citations: 'citations',
  };
  const status = panel.querySelector<HTMLElement>('[data-compare-status]');

  function update(): void {
    const a = byId.get(selects[0]!.value);
    const b = byId.get(selects[1]!.value);
    if (a === undefined || b === undefined) return;
    for (const [side, entry] of [
      ['a', a],
      ['b', b],
    ] as const) {
      for (const [field, option] of Object.entries(fields)) {
        const target = panel.querySelector<HTMLElement>(
          `[data-compare-field="${side}-${field}"]`,
        );
        if (target === null) continue;
        const value = entry[option];
        target.textContent =
          field === 'apps'
            ? `${String(value)} of ${payload.denominator}`
            : String(value);
      }
    }
    if (status !== null)
      status.textContent = `Comparing ${a.name} and ${b.name}.`;
  }

  function setSelection(compare: DashboardCompareState | null): void {
    const first = selects[0]!;
    const second = selects[1]!;
    if (compare === null) {
      if (optionExists(first, initialPair[0])) first.value = initialPair[0];
      if (optionExists(second, initialPair[1])) second.value = initialPair[1];
      update();
      return;
    }
    if (optionExists(first, compare.a) && optionExists(second, compare.b)) {
      first.value = compare.a;
      second.value = compare.b;
      update();
    }
  }

  for (const select of selects)
    select.addEventListener('change', () => {
      update();
      onChange?.();
    });
  update();
  return setSelection;
}

function stateText(
  implementation: VersionSnapshot['implementations'][number] | null,
): string {
  if (implementation === null) return 'No accepted observation';
  const presence = implementation.presences
    .map((state) => presenceLabel(state))
    .join(', ');
  const coverage = implementation.coverage
    .map((state) => coverageLabel(state))
    .join(', ');
  return `${presence} · ${coverage} · ${
    implementation.observations
  } observation${implementation.observations === 1 ? '' : 's'}`;
}

function renderVersionDiff(
  panel: HTMLElement,
  snapshots: readonly VersionSnapshot[],
): void {
  const fromSelect = panel.querySelector<HTMLSelectElement>(
    '[data-version-from]',
  );
  const toSelect = panel.querySelector<HTMLSelectElement>('[data-version-to]');
  const body = panel.querySelector<HTMLElement>('[data-version-diff-body]');
  const summary = panel.querySelector<HTMLElement>(
    '[data-version-diff-summary]',
  );
  if (fromSelect === null || toSelect === null || body === null) return;
  const from = snapshots.find((snapshot) => snapshot.key === fromSelect.value);
  const to = snapshots.find((snapshot) => snapshot.key === toSelect.value);
  if (from === undefined || to === undefined) return;
  const diff = diffVersionSnapshots(from, to);
  body.replaceChildren();
  if (diff.entries.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 4;
    cell.className = 'px-3 py-3 text-[11px] leading-relaxed text-zinc-400';
    cell.textContent =
      'Neither snapshot has an accepted implementation observation. No transition is inferred.';
    row.appendChild(cell);
    body.appendChild(row);
  }
  for (const entry of diff.entries) {
    const row = document.createElement('tr');

    const transitionCell = document.createElement('td');
    transitionCell.className = 'px-3 py-2.5 align-top';
    const badges = document.createElement('span');
    badges.className = 'flex flex-wrap gap-1';
    for (const transition of entry.transitions) {
      const badge = document.createElement('span');
      badge.className =
        'inline-flex border px-1.5 py-0.5 font-mono text-[9px] border-white/[0.14] text-zinc-200';
      badge.textContent = versionTransitionLabel(transition);
      badge.title = versionTransitionDescription(transition);
      badges.appendChild(badge);
    }
    transitionCell.appendChild(badges);

    const implementationCell = document.createElement('td');
    implementationCell.className = 'px-3 py-2.5 align-top';
    const name = document.createElement('span');
    name.className = 'block text-zinc-200';
    name.textContent = entry.name;
    const meta = document.createElement('span');
    meta.className = 'mt-0.5 block font-mono text-[9px] text-zinc-500';
    meta.textContent = `${entry.provider ?? 'Provider unknown'} · ${
      entry.category === 'unknown'
        ? 'Unknown implementation'
        : categoryLabel(entry.category)
    }`;
    implementationCell.append(name, meta);

    const beforeCell = document.createElement('td');
    beforeCell.className =
      'px-3 py-2.5 align-top text-[11px] leading-relaxed text-zinc-300';
    beforeCell.textContent = stateText(entry.before);
    const afterCell = document.createElement('td');
    afterCell.className =
      'px-3 py-2.5 align-top text-[11px] leading-relaxed text-zinc-300';
    afterCell.textContent = stateText(entry.after);
    row.append(transitionCell, implementationCell, beforeCell, afterCell);
    body.appendChild(row);
  }
  if (summary !== null) {
    const counts = (
      [
        'added',
        'no-longer-observed',
        'now-not-detected-in-scope',
        'presence-unknown',
        'presence-changed',
        'coverage-changed',
        'unchanged',
      ] as const
    )
      .filter((transition) => diff.counts[transition] > 0)
      .map(
        (transition) =>
          `${versionTransitionLabel(transition)} ${diff.counts[transition]}`,
      );
    summary.textContent = `Comparing ${from.appName} ${from.version} with ${to.appName} ${to.version}: ${diff.entries.length} implementation${diff.entries.length === 1 ? '' : 's'} (${counts.join(' · ') || 'no transitions'}).`;
  }
}

function initVersionTimeline(panel: HTMLElement): void {
  const script = panel.querySelector<HTMLScriptElement>(
    '[data-version-diff-data]',
  );
  if (!script?.textContent) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(script.textContent) as unknown;
  } catch {
    return;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    !('snapshots' in parsed) ||
    !Array.isArray(parsed.snapshots)
  )
    return;
  const snapshots: readonly VersionSnapshot[] = parsed.snapshots;
  for (const select of panel.querySelectorAll<HTMLSelectElement>(
    '[data-version-from], [data-version-to]',
  ))
    select.addEventListener('change', () =>
      renderVersionDiff(panel, snapshots),
    );
}

function readSimulatorSelection(
  panel: HTMLElement,
): Record<string, Record<string, OptionValue>> {
  const selection: Record<string, Record<string, OptionValue>> = {};
  for (const control of panel.querySelectorAll<
    HTMLInputElement | HTMLSelectElement
  >('[data-sim-option]')) {
    const patchKey = control.dataset.simPatchKey;
    const optionKey = control.dataset.simOptionKey;
    if (!patchKey || !optionKey) continue;
    let value: OptionValue;
    if (control.dataset.simControl === 'boolean') {
      value = (control as HTMLInputElement).checked;
    } else if (control.dataset.simControl === 'number') {
      value =
        control.value === ''
          ? ''
          : Number.isFinite(Number(control.value))
            ? Number(control.value)
            : '';
    } else value = control.value;
    (selection[patchKey] ??= {})[optionKey] = value;
  }
  return selection;
}

function updateSimulator(panel: HTMLElement): void {
  const script = panel.querySelector<HTMLScriptElement>(
    '[data-simulator-data]',
  );
  if (!script?.textContent) return;
  let payload: SimulatorPayload;
  try {
    payload = JSON.parse(script.textContent) as SimulatorPayload;
  } catch {
    return;
  }
  const summary = summarizeSimulatorGroups(
    payload.groups,
    payload.registry,
    readSimulatorSelection(panel),
  );
  for (const field of [
    'total',
    'addressed',
    'partial',
    'outside',
    'unknown',
  ] as const) {
    const target = panel.querySelector<HTMLElement>(
      `[data-sim-summary="${field}"]`,
    );
    if (target !== null) target.textContent = String(summary[field]);
  }
  const summaryText = panel.querySelector<HTMLElement>(
    '[data-simulator-summary]',
  );
  if (summaryText !== null)
    summaryText.textContent = `Selected configuration: ${summary.addressed} addressed, ${summary.partial} partial, ${summary.outside} outside the selected configuration, ${summary.unknown} unknown of ${summary.total} accepted observations.`;
  const supportSummary = panel.querySelector<HTMLElement>(
    '[data-simulator-support-summary]',
  );
  if (supportSummary !== null)
    supportSummary.textContent = `Supported targets: ${summary.supported.total} accepted, ${summary.supported.addressed} addressed, ${summary.supported.partial} partial. Historical targets: ${summary.historical.total} accepted, ${summary.historical.addressed} addressed, ${summary.historical.partial} partial.${
      summary.uncatalogued.total > 0
        ? ` Uncatalogued targets: ${summary.uncatalogued.total} accepted.`
        : ''
    }`;
  for (const row of panel.querySelectorAll<HTMLElement>('[data-sim-group]')) {
    const key = row.dataset.simGroup;
    if (key === undefined) continue;
    const counts: SimulatorStateCounts | undefined = summary.groups[key];
    if (counts === undefined) continue;
    for (const state of [
      'addressed',
      'partial',
      'outside',
      'unknown',
    ] as const) {
      const cell = row.querySelector<HTMLElement>(
        `[data-sim-group-state="${state}"]`,
      );
      if (cell !== null) cell.textContent = String(counts[state]);
    }
  }
}

function initSimulator(panel: HTMLElement): void {
  const script = panel.querySelector<HTMLScriptElement>(
    '[data-simulator-data]',
  );
  if (!script?.textContent) return;
  for (const control of panel.querySelectorAll<
    HTMLInputElement | HTMLSelectElement
  >('[data-sim-option]'))
    control.disabled = false;
  panel.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLElement && target.matches('[data-sim-option]'))
      updateSimulator(panel);
  });
}

function collectUrlOptions(
  root: HTMLElement,
  panels: readonly HTMLElement[],
): DashboardUrlOptions {
  const scopes = new Set<string>();
  for (const option of root.querySelectorAll<HTMLOptionElement>(
    '[data-insights-scope] option',
  ))
    scopes.add(option.value);
  const values = (selector: string): string[] => {
    const set = new Set<string>();
    for (const panel of panels)
      for (const select of panel.querySelectorAll<HTMLSelectElement>(selector))
        for (const option of select.options) set.add(option.value);
    return [...set].filter((value) => value !== 'all').sort();
  };
  const implementations = new Set<string>();
  for (const panel of panels)
    for (const select of panel.querySelectorAll<HTMLSelectElement>(
      '[data-compare-select]',
    ))
      for (const option of select.options) implementations.add(option.value);
  return {
    scopes: [...scopes] as DashboardUrlOptions['scopes'],
    categories: [
      ...new Set([
        ...values('[data-insights-filter="category"]'),
        ...values('[data-matrix-category]'),
      ]),
    ].sort(),
    parties: values('[data-insights-filter="party"]'),
    apps: [
      ...new Set([
        ...values('[data-insights-filter="app"]'),
        ...values('[data-matrix-app]'),
      ]),
    ].sort(),
    versions: values('[data-insights-filter="version"]'),
    coverage: values('[data-insights-filter="coverage"]'),
    evidence: values('[data-insights-filter="evidence"]'),
    implementations: [...implementations].sort(),
  };
}

function applyUrlState(
  state: DashboardUrlState,
  scopeSelect: HTMLSelectElement | null,
  panels: readonly HTMLElement[],
  compareSetters: ReadonlyMap<
    HTMLElement,
    (compare: DashboardCompareState | null) => void
  >,
  syncScope: () => void,
): void {
  if (scopeSelect !== null && optionExists(scopeSelect, state.scope))
    scopeSelect.value = state.scope;
  syncScope();
  for (const panel of panels) {
    for (const select of panel.querySelectorAll<HTMLSelectElement>(
      '[data-insights-filter]',
    )) {
      const key = select.dataset.insightsFilter as
        keyof AtlasFilterState | undefined;
      if (key === undefined || !(key in state.atlas)) continue;
      const value = state.atlas[key];
      select.value = optionExists(select, value) ? value : 'all';
    }
    applyAtlasFilters(panel);
    applyMatrixState(panel, state.matrix);
    compareSetters.get(panel)?.(state.compare);
  }
  const appParam = new URLSearchParams(window.location.search).get('app');
  if (
    appParam !== null &&
    scopeSelect !== null &&
    !new URLSearchParams(window.location.search).has('scope')
  ) {
    const supported = panels.find(
      (panel) => panel.dataset.insightsScopePanel === 'supported',
    );
    const supportedSelect = supported?.querySelector<HTMLSelectElement>(
      '[data-insights-filter="app"]',
    );
    const matched = panels.find((panel) => {
      const select = panel.querySelector<HTMLSelectElement>(
        '[data-insights-filter="app"]',
      );
      return optionExists(select, appParam);
    });
    if (
      supportedSelect !== null &&
      supportedSelect !== undefined &&
      !optionExists(supportedSelect, appParam) &&
      matched !== undefined &&
      matched.dataset.insightsScopePanel !== 'supported'
    ) {
      scopeSelect.value =
        matched.dataset.insightsScopePanel ?? scopeSelect.value;
      syncScope();
    }
  }
}

function readUrlState(
  scopeSelect: HTMLSelectElement | null,
  panels: readonly HTMLElement[],
): DashboardUrlState {
  const active =
    panels.find(
      (panel) =>
        panel.dataset.insightsScopePanel ===
        (scopeSelect?.value ?? 'supported'),
    ) ?? panels[0]!;
  const compareSelects = [
    ...active.querySelectorAll<HTMLSelectElement>('[data-compare-select]'),
  ];
  const compare =
    compareSelects.length >= 2 &&
    compareSelects[0]!.value.length > 0 &&
    compareSelects[1]!.value.length > 0
      ? {
          a: compareSelects[0]!.value,
          b: compareSelects[1]!.value,
        }
      : null;
  return {
    scope: (scopeSelect?.value ?? 'supported') as DashboardUrlState['scope'],
    atlas: readAtlasFilters(active),
    matrix: readMatrixState(active),
    compare,
  };
}

function initDashboard(root: HTMLElement): void {
  if (root.dataset.insightsReady === 'true') return;
  root.dataset.insightsReady = 'true';

  for (const control of root.querySelectorAll<HTMLElement>(
    '[data-insights-controls]',
  ))
    control.hidden = false;

  const scopeSelect = root.querySelector<HTMLSelectElement>(
    '[data-insights-scope]',
  );
  const panels = [
    ...root.querySelectorAll<HTMLElement>('[data-insights-scope-panel]'),
  ];
  const urlOptions = collectUrlOptions(root, panels);
  const compareSetters = new Map<
    HTMLElement,
    (compare: DashboardCompareState | null) => void
  >();

  function syncScope(): void {
    if (scopeSelect === null) return;
    for (const panel of panels)
      panel.hidden = panel.dataset.insightsScopePanel !== scopeSelect.value;
  }

  function pushState(): void {
    const state = readUrlState(scopeSelect, panels);
    const search = toDashboardSearch(state);
    if (search === window.location.search) return;
    window.history.pushState(
      null,
      '',
      `${window.location.pathname}${search}${window.location.hash}`,
    );
  }

  for (const panel of panels) {
    const filters = panel.querySelectorAll<HTMLSelectElement>(
      '[data-insights-filter]',
    );
    for (const select of filters)
      select.addEventListener('change', () => {
        applyAtlasFilters(panel);
        pushState();
      });
    const clear = panel.querySelector<HTMLButtonElement>(
      '[data-insights-atlas-clear]',
    );
    clear?.addEventListener('click', () => {
      for (const select of filters) select.value = 'all';
      applyAtlasFilters(panel);
      pushState();
    });

    const matrixControls = panel.querySelectorAll<HTMLSelectElement>(
      '[data-matrix-app], [data-matrix-category], [data-matrix-sort]',
    );
    for (const select of matrixControls)
      select.addEventListener('change', () => {
        applyMatrixControls(panel);
        pushState();
      });
    const matrixClear = panel.querySelector<HTMLButtonElement>(
      '[data-matrix-clear]',
    );
    matrixClear?.addEventListener('click', () => {
      const app = panel.querySelector<HTMLSelectElement>('[data-matrix-app]');
      const category = panel.querySelector<HTMLSelectElement>(
        '[data-matrix-category]',
      );
      const sort = panel.querySelector<HTMLSelectElement>('[data-matrix-sort]');
      if (app !== null) app.value = 'all';
      if (category !== null) category.value = 'all';
      if (sort !== null) sort.value = 'observations';
      applyMatrixControls(panel);
      pushState();
    });

    applyAtlasFilters(panel);
    applyMatrixControls(panel);
    const setCompare = initCompare(panel, pushState);
    compareSetters.set(panel, setCompare);
    initVersionTimeline(panel);
    initSimulator(panel);
  }

  syncScope();
  scopeSelect?.addEventListener('change', () => {
    syncScope();
    pushState();
  });

  const state = parseDashboardUrlState(window.location.search, urlOptions);
  applyUrlState(state, scopeSelect, panels, compareSetters, syncScope);
  const normalized = toDashboardSearch(readUrlState(scopeSelect, panels));
  if (normalized !== window.location.search) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${normalized}${window.location.hash}`,
    );
  }

  const share = root.querySelector<HTMLButtonElement>('[data-insights-share]');
  const shareStatus = root.querySelector<HTMLElement>(
    '[data-insights-share-status]',
  );
  share?.addEventListener('click', async () => {
    if (shareStatus === null) return;
    const url = window.location.href;
    try {
      if (navigator.clipboard?.writeText === undefined)
        throw new Error('no clipboard');
      await navigator.clipboard.writeText(url);
      shareStatus.textContent = 'Shareable link copied.';
    } catch {
      shareStatus.textContent =
        'Copy failed. The address bar contains the same validated filters.';
    }
  });

  window.addEventListener('popstate', () => {
    const next = parseDashboardUrlState(window.location.search, urlOptions);
    applyUrlState(next, scopeSelect, panels, compareSetters, syncScope);
  });
}

for (const root of document.querySelectorAll<HTMLElement>(
  '[data-insights-dashboard]',
)) {
  initDashboard(root);
}
