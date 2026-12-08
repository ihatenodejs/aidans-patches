import {
  type AtlasFilterState,
  type CompareEntry,
  matchesAtlasFilters,
} from '../data/insights-dashboard';

interface ComparePayload {
  readonly denominator: number;
  readonly entries: readonly CompareEntry[];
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
  let visibleColumns = 0;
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
  visibleColumns = seenColumns.size;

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

function initCompare(panel: HTMLElement): void {
  const script = panel.querySelector<HTMLScriptElement>(
    '[data-insights-compare-data]',
  );
  const selects = [
    ...panel.querySelectorAll<HTMLSelectElement>('[data-compare-select]'),
  ];
  if (!script?.textContent || selects.length < 2) return;
  let payload: ComparePayload;
  try {
    payload = JSON.parse(script.textContent) as ComparePayload;
  } catch {
    return;
  }
  const byId = new Map(payload.entries.map((entry) => [entry.id, entry]));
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

  for (const select of selects) select.addEventListener('change', update);
  update();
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

  function syncScope(): void {
    if (scopeSelect === null) return;
    for (const panel of panels)
      panel.hidden = panel.dataset.insightsScopePanel !== scopeSelect.value;
  }

  for (const panel of panels) {
    const filters = panel.querySelectorAll<HTMLSelectElement>(
      '[data-insights-filter]',
    );
    for (const select of filters)
      select.addEventListener('change', () => applyAtlasFilters(panel));
    const clear = panel.querySelector<HTMLButtonElement>(
      '[data-insights-atlas-clear]',
    );
    clear?.addEventListener('click', () => {
      for (const select of filters) select.value = 'all';
      applyAtlasFilters(panel);
    });

    const matrixControls = panel.querySelectorAll<HTMLSelectElement>(
      '[data-matrix-app], [data-matrix-category], [data-matrix-sort]',
    );
    for (const select of matrixControls)
      select.addEventListener('change', () => applyMatrixControls(panel));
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
    });

    applyAtlasFilters(panel);
    applyMatrixControls(panel);
    initCompare(panel);
  }

  const params = new URLSearchParams(window.location.search);
  const scopeParam = params.get('scope');
  if (
    scopeSelect !== null &&
    scopeParam !== null &&
    [...scopeSelect.options].some((option) => option.value === scopeParam)
  )
    scopeSelect.value = scopeParam;

  syncScope();
  scopeSelect?.addEventListener('change', syncScope);

  const appParam = params.get('app');
  if (appParam !== null) {
    let matchedPanel: HTMLElement | null = null;
    for (const panel of panels) {
      const appSelect = panel.querySelector<HTMLSelectElement>(
        '[data-insights-filter="app"]',
      );
      if (
        appSelect !== null &&
        [...appSelect.options].some((option) => option.value === appParam)
      ) {
        appSelect.value = appParam;
        applyAtlasFilters(panel);
        matchedPanel = panel;
      }
    }
    const supported = panels.find(
      (panel) => panel.dataset.insightsScopePanel === 'supported',
    );
    const supportedAppSelect = supported?.querySelector<HTMLSelectElement>(
      '[data-insights-filter="app"]',
    );
    const supportedHasOption =
      supportedAppSelect !== null &&
      supportedAppSelect !== undefined &&
      [...supportedAppSelect.options].some(
        (option) => option.value === appParam,
      );
    if (
      scopeSelect !== null &&
      scopeParam === null &&
      !supportedHasOption &&
      matchedPanel !== null &&
      matchedPanel.dataset.insightsScopePanel !== 'supported'
    ) {
      scopeSelect.value =
        matchedPanel.dataset.insightsScopePanel ?? 'supported';
      syncScope();
    }
  }
}

for (const root of document.querySelectorAll<HTMLElement>(
  '[data-insights-dashboard]',
)) {
  initDashboard(root);
}
