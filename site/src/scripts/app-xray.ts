import {
  evaluateXrayOption,
  optionMatchLabel,
  optionMatchState,
  optionSummaryLabel,
  type XrayPatchRegistryEntry,
} from '../data/app-xray';
import type { OptionValue } from '../data/option-predicate';

const MATCH_CLASSES: Record<string, string> = {
  match: 'text-emerald-300',
  mismatch: 'text-rose-300',
  unknown: 'text-amber-300',
  none: 'text-zinc-400',
};

function initAppXray(root: HTMLElement): void {
  if (root.dataset.xrayReady === 'true') return;
  root.dataset.xrayReady = 'true';
  const versionSelect = root.querySelector<HTMLSelectElement>(
    '[data-xray-version]',
  );
  const versionPanels = [
    ...root.querySelectorAll<HTMLElement>('[data-xray-version-panel]'),
  ];
  const status = root.querySelector<HTMLElement>('[data-xray-status]');

  const controls = root.querySelectorAll<HTMLSelectElement | HTMLInputElement>(
    '[data-xray-version], [data-xray-variant], [data-xray-artifact], [data-xray-option]',
  );
  for (const control of controls) control.disabled = false;

  function updateStatus(label: string): void {
    if (status === null) return;
    status.textContent = label ? `Showing ${label}.` : '';
  }

  function sync(): void {
    const versionIndex = Math.max(0, versionSelect?.selectedIndex ?? 0);
    for (const [index, panel] of versionPanels.entries()) {
      panel.hidden = index !== versionIndex;
    }
    const versionPanel = versionPanels[versionIndex];
    if (versionPanel === undefined) {
      updateStatus('');
      return;
    }

    const variantSelect = versionPanel.querySelector<HTMLSelectElement>(
      '[data-xray-variant]',
    );
    const variantPanels = [
      ...versionPanel.querySelectorAll<HTMLElement>(
        '[data-xray-variant-panel]',
      ),
    ];
    const variantIndex = Math.max(0, variantSelect?.selectedIndex ?? 0);
    for (const [index, panel] of variantPanels.entries()) {
      panel.hidden = index !== variantIndex;
    }
    const variantPanel = variantPanels[variantIndex];
    if (variantPanel === undefined) {
      updateStatus(versionPanel.dataset.xraySelectionLabel ?? '');
      return;
    }

    const artifactSelect = variantPanel.querySelector<HTMLSelectElement>(
      '[data-xray-artifact]',
    );
    const artifactPanels = [
      ...variantPanel.querySelectorAll<HTMLElement>(
        '[data-xray-artifact-panel]',
      ),
    ];
    const artifactIndex = Math.max(0, artifactSelect?.selectedIndex ?? 0);
    for (const [index, panel] of artifactPanels.entries()) {
      panel.hidden = index !== artifactIndex;
    }

    const detail =
      artifactPanels[artifactIndex]?.querySelector<HTMLElement>(
        '[data-xray-selection-label]',
      )?.dataset.xraySelectionLabel ?? '';
    const versionLabel = versionPanel.dataset.xraySelectionLabel ?? '';
    updateStatus(
      [versionLabel, detail].filter((part) => part.length > 0).join(', '),
    );
  }

  function panelRegistry(
    panel: HTMLElement,
  ): Record<string, XrayPatchRegistryEntry> {
    const script = panel.querySelector<HTMLScriptElement>(
      '[data-xray-patch-registry]',
    );
    if (!script?.textContent) return {};
    try {
      return JSON.parse(script.textContent) as Record<
        string,
        XrayPatchRegistryEntry
      >;
    } catch {
      return {};
    }
  }

  function applyOptions(panel: HTMLElement): void {
    const registry = panelRegistry(panel);
    const selection: Record<string, Record<string, OptionValue>> = {};
    for (const control of panel.querySelectorAll<
      HTMLInputElement | HTMLSelectElement
    >('[data-xray-option]')) {
      const patchKey = control.dataset.xrayPatchKey;
      const optionKey = control.dataset.xrayOptionKey;
      if (!patchKey || !optionKey) continue;
      const entry = registry[patchKey];
      if (entry === undefined) continue;
      let value: OptionValue;
      if (control.dataset.xrayControl === 'boolean') {
        value = (control as HTMLInputElement).checked;
      } else if (control.dataset.xrayControl === 'number') {
        value =
          control.value === ''
            ? ''
            : Number.isFinite(Number(control.value))
              ? Number(control.value)
              : '';
      } else {
        value = control.value;
      }
      (selection[entry.name] ??= {})[optionKey] = value;
    }

    const summary = { matching: 0, differing: 0, unknown: 0 };
    for (const row of panel.querySelectorAll<HTMLElement>(
      '[data-xray-finding]',
    )) {
      const patchKey = row.dataset.xrayPatchKey;
      const rawPredicate = row.dataset.xrayPredicate;
      if (!patchKey || !rawPredicate) continue;
      let predicate: Record<string, OptionValue>;
      try {
        predicate = JSON.parse(rawPredicate) as Record<string, OptionValue>;
      } catch {
        continue;
      }
      const state = optionMatchState(
        evaluateXrayOption(predicate, registry[patchKey] ?? null, selection),
      );
      const label = row.querySelector<HTMLElement>('[data-xray-option-match]');
      if (label !== null) {
        label.textContent = optionMatchLabel(state);
        label.dataset.matchState = state;
        label.classList.remove(...Object.values(MATCH_CLASSES));
        label.classList.add(MATCH_CLASSES[state]!);
      }
      if (state === 'match') summary.matching += 1;
      else if (state === 'mismatch') summary.differing += 1;
      else summary.unknown += 1;
    }

    const summaryEl = panel.querySelector<HTMLElement>(
      '[data-xray-option-summary]',
    );
    if (summaryEl !== null) {
      summaryEl.textContent = `Declared predicates: ${optionSummaryLabel(summary)}`;
    }
  }

  root.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (
      target.matches(
        '[data-xray-version], [data-xray-variant], [data-xray-artifact]',
      )
    ) {
      sync();
      return;
    }
    if (target.matches('[data-xray-option]')) {
      const panel = target.closest<HTMLElement>('[data-xray-artifact-panel]');
      if (panel !== null) applyOptions(panel);
    }
  });

  sync();
}

for (const root of document.querySelectorAll<HTMLElement>('[data-app-xray]')) {
  initAppXray(root);
}
