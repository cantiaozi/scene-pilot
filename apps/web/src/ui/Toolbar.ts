import type { CameraPreset } from '@scenepilot/protocol';

export interface ToolbarActions {
  setPreset: (preset: CameraPreset) => void;
  fitAll: () => void;
  screenshot: () => void;
  reset?: () => void;
}

const PRESETS: { preset: CameraPreset; label: string; title: string }[] = [
  { preset: 'front', label: '前', title: '前视图 (Front)' },
  { preset: 'back', label: '后', title: '后视图 (Back)' },
  { preset: 'left', label: '左', title: '左视图 (Left)' },
  { preset: 'right', label: '右', title: '右视图 (Right)' },
  { preset: 'top', label: '上', title: '俯视图 (Top)' },
  { preset: 'bottom', label: '下', title: '仰视图 (Bottom)' },
  { preset: 'iso', label: '等轴测', title: '等轴测 (Iso)' },
];

export class Toolbar {
  constructor(host: HTMLElement, actions: ToolbarActions) {
    host.innerHTML = `
      <div class="toolbar-group" role="group" aria-label="相机预设">
        ${PRESETS.map(
          (item) =>
            `<button type="button" class="toolbar-btn" data-preset="${item.preset}" title="${item.title}">${item.label}</button>`,
        ).join('')}
      </div>
      <span class="toolbar-sep"></span>
      <button type="button" class="toolbar-btn toolbar-icon" data-action="fit" title="全览 FitAll">
        <svg viewBox="0 0 20 20" width="15" height="15"><path d="M3 7V3h4M17 7V3h-4M3 13v4h4M17 13v4h-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        全览
      </button>
      <button type="button" class="toolbar-btn toolbar-icon" data-action="screenshot" title="导出 1920×1080 PNG">
        <svg viewBox="0 0 20 20" width="15" height="15"><path d="M4 7h3l1.2-2h3.6L13 7h3v9H4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="10" cy="11" r="2.4" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>
        出图
      </button>
    `;

    host.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLElement>('button');
      if (!button) return;
      const preset = button.dataset.preset as CameraPreset | undefined;
      if (preset) {
        actions.setPreset(preset);
        return;
      }
      const action = button.dataset.action;
      if (action === 'fit') actions.fitAll();
      if (action === 'screenshot') actions.screenshot();
      if (action === 'reset') actions.reset?.();
    });
  }
}
