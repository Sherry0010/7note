// Only static labels and field IDs are used in the template. Apply saved values via the DOM.
export function settingsControl(id: string, title: string, description = '', unit = '', max = 0): string {
  const control = unit
    ? `<span class="backup-number"><input type="number" id="${id}" min="1" max="${max}" step="1" required>${unit}</span>`
    : `<span class="toggle-switch"><input type="checkbox" id="${id}"><span class="toggle-track"></span></span>`;
  return `<label class="setting-row"><span class="setting-row-info">
    <span class="setting-row-label">${title}</span>
    ${description ? `<span class="setting-row-desc">${description}</span>` : ''}
    </span>${control}</label>`;
}

export function bindSettingsControls<T extends Record<string, boolean | number | string>>(
  prefix: string, settings: T, update: (change: Partial<T>) => void, disabled: string[],
): void {
  for (const [key, value] of Object.entries(settings)) {
    const input = document.getElementById(prefix + key) as HTMLInputElement | null;
    if (!input || input.type === 'text') continue;
    if (input.type === 'checkbox') input.checked = Boolean(value);
    else input.value = String(value);
    input.disabled = disabled.includes(key);
    input.onchange = () => {
      if (!input.reportValidity()) {
        input.value = String(value);
        return;
      }
      update({ [key]: input.type === 'checkbox' ? input.checked : input.valueAsNumber } as Partial<T>);
    };
  }
}
