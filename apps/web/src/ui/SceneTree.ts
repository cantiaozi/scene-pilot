import {
  COLORMAPS,
  type ColormapName,
  type SceneState,
} from '@scenepilot/protocol';
import type { SceneStore } from '../store/sceneStore.js';
import { escapeHtml, formatNumber } from './dom.js';
import { showToast } from './toast.js';

export interface SceneTreeOptions {
  /** Called when the pointer enters/leaves an entity row (null = no row). */
  onHoverEntity?: (entityId: string | null) => void;
}

export class SceneTree {
  private readonly host: HTMLElement;
  private readonly store: SceneStore;
  private readonly options: SceneTreeOptions;
  private hoveredEntityId: string | null = null;
  private pointerEntityId: string | null = null;

  constructor(host: HTMLElement, store: SceneStore, options: SceneTreeOptions = {}) {
    this.host = host;
    this.store = store;
    this.options = options;
    this.host.addEventListener('change', this.handleChange);
    this.host.addEventListener('click', this.handleClick);
    this.host.addEventListener('pointerover', this.handlePointerOver);
    this.host.addEventListener('pointerleave', this.handlePointerLeave);
  }

  /** Highlight the row that matches a part hovered in the 3D viewport. */
  setHoveredEntity(entityId: string | null): void {
    this.markHovered(entityId);
  }

  private markHovered(entityId: string | null): void {
    if (this.hoveredEntityId === entityId) return;
    this.hoveredEntityId = entityId;
    this.applyHoveredClass();
  }

  private applyHoveredClass(): void {
    const hovered = this.hoveredEntityId;
    for (const row of this.host.querySelectorAll<HTMLElement>('.entity-row')) {
      row.classList.toggle('hovered', hovered !== null && row.dataset.entityId === hovered);
    }
  }

  private handlePointerOver = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>('.entity-row[data-entity-id]');
    const entityId = row?.dataset.entityId ?? null;
    if (entityId === this.pointerEntityId) return;
    this.pointerEntityId = entityId;
    this.markHovered(entityId);
    this.options.onHoverEntity?.(entityId);
  };

  private handlePointerLeave = (): void => {
    if (this.pointerEntityId === null && this.hoveredEntityId === null) return;
    this.pointerEntityId = null;
    this.markHovered(null);
    this.options.onHoverEntity?.(null);
  };

  private handleChange = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
    const id = target.dataset.entityId;
    if (!id) return;
    void this.store.safeDispatch({ type: 'setVisibility', ids: [id], visible: target.checked });
  };

  private handleClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.closest('input[type="checkbox"]')) return;

    const fieldRow = target.closest<HTMLElement>('[data-field-name]');
    if (fieldRow) {
      const name = fieldRow.dataset.fieldName;
      if (!name) return;
      const state = this.store.getState();
      const meta = state.fields[name];
      if (!meta) return;
      const same = state.display.field?.name === name;
      const colormap = same ? state.display.field?.colormap ?? 'turbo' : 'turbo';
      const range = same ? state.display.field?.range ?? [meta.min, meta.max] : [meta.min, meta.max];
      const visible = same ? !(state.display.field?.visible ?? true) : true;
      void this.store.safeDispatch({
        type: 'showField',
        name,
        colormap,
        range: [range[0], range[1]],
        visible,
      });
      showToast(`已${visible ? '显示' : '隐藏'} ${name}`, 'success');
      return;
    }

    const row = target.closest<HTMLElement>('[data-entity-id]');
    if (row) {
      const id = row.dataset.entityId;
      if (!id) return;
      const state = this.store.getState();
      const selected = state.selection.includes(id) && state.selection.length === 1;
      void this.store.safeDispatch({ type: 'select', ids: selected ? [] : [id] });
    }
  };

  render(state: SceneState): void {
    const scrollTop = this.host.scrollTop;
    const entities = Object.values(state.entities);
    const selected = new Set(state.selection);
    const activeField = state.display.field?.name ?? null;

    const entityRows = entities
      .map((entity) => {
        const bounds = entity.bounds;
        const size = [
          bounds.max[0] - bounds.min[0],
          bounds.max[1] - bounds.min[1],
          bounds.max[2] - bounds.min[2],
        ]
          .map((value) => value.toFixed(2))
          .join(' × ');
        return `
          <div class="entity-row ${selected.has(entity.id) ? 'selected' : ''} ${entity.visible ? '' : 'is-hidden'}" data-entity-id="${escapeHtml(entity.id)}">
            <label class="entity-toggle" title="显示/隐藏">
              <input type="checkbox" data-entity-id="${escapeHtml(entity.id)}" ${entity.visible ? 'checked' : ''} />
              <span class="entity-check"></span>
            </label>
            <div class="entity-main">
              <div class="entity-name">${escapeHtml(entity.name)}</div>
              <div class="entity-meta"><span class="type-badge">${entity.type}</span><span>${size} m</span></div>
            </div>
            <span class="entity-id">${escapeHtml(entity.id)}</span>
          </div>`;
      })
      .join('');

    const fieldRows = Object.values(state.fields)
      .map((field) => {
        // A hidden field keeps display.field populated so it can be toggled back
        // on, but it must not render as the active "显示中" row.
        const active = activeField === field.name && state.display.field?.visible === true;
        const range = field.dimension === 1 ? `${field.min} … ${field.max} ${field.unit ?? ''}` : `${field.min} … ${field.max} ${field.unit ?? ''}`;
        return `
          <button type="button" class="field-row ${active ? 'active' : ''}" data-field-name="${escapeHtml(field.name)}">
            <span class="field-dot"></span>
            <span class="field-main">
              <span class="field-name">${escapeHtml(field.name)}</span>
              <span class="field-meta">${field.dimension === 3 ? 'vector3' : 'scalar'} · ${escapeHtml(range.trim())}</span>
            </span>
            ${active ? '<span class="field-active">显示中</span>' : '<span class="field-action">显示</span>'}
          </button>`;
      })
      .join('');

    const probeRows = state.probes.length
      ? state.probes
          .slice(-8)
          .reverse()
          .map((probe) => {
            const entity = state.entities[probe.entityId];
            return `
              <div class="probe-row">
                <span class="probe-name">${escapeHtml(entity?.name ?? probe.entityId)}</span>
                <span class="probe-field">${escapeHtml(probe.field)}</span>
                <span class="probe-value">${probe.value.toFixed(3)}</span>
              </div>`;
          })
          .join('')
      : '<div class="empty-note">点击画布上的实体读取场值</div>';

    this.host.innerHTML = `
      <div class="panel-head">
        <div>
          <h2>场景树</h2>
          <p>${escapeHtml(state.model.name)} · ${entities.length} 实体 · ${formatNumber(state.model.triangleCount)} 面</p>
        </div>
        <span class="rev-badge">r${state.revision}</span>
      </div>
      <div class="panel-section">
        <div class="section-title"><span>实体</span><span>${entities.filter((entity) => entity.visible).length}/${entities.length}</span></div>
        <div class="entity-list">${entityRows || '<div class="empty-note">无实体</div>'}</div>
      </div>
      <div class="panel-section">
        <div class="section-title"><span>场</span><span>${Object.keys(state.fields).length}</span></div>
        <div class="field-list">${fieldRows || '<div class="empty-note">无场数据</div>'}</div>
      </div>
      <div class="panel-section">
        <div class="section-title"><span>探针</span><span>${state.probes.length}</span></div>
        <div class="probe-list">${probeRows}</div>
      </div>
      <div class="palette-note">
        <div class="section-title"><span>色带</span><span>${COLORMAPS.length}</span></div>
        <div class="palette-chips">${COLORMAPS.map((name: ColormapName) => `<span class="palette-chip" data-colormap="${name}">${name}</span>`).join('')}</div>
      </div>
    `;
    this.applyHoveredClass();
    this.host.scrollTop = scrollTop;
  }
}
