import { ToolFailure } from '../errors.js';
import { AXES, CAMERA_PRESETS, COLORMAPS, FIELD_COMPONENTS } from '../version.js';
import type { Command } from './commands.js';
import type { Axis, Entity, FieldMeta, SceneState } from './types.js';
import { computeCamera, isCameraPreset } from './camera.js';
import { boundsCenter, isFiniteVec3 } from './vectors.js';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function cloneState(state: SceneState): SceneState {
  return structuredClone(state);
}

function requireEntity(state: SceneState, id: string): Entity {
  const entity = state.entities[id];
  if (!entity) {
    const available = Object.values(state.entities)
      .slice(0, 8)
      .map((e) => `${e.id}(${e.name})`)
      .join('、');
    throw new ToolFailure(
      'NOT_FOUND',
      `实体 ${id} 不存在`,
      `请先调用 scene_describe 获取真实 id。可用实体：${available || '（无）'}`,
      { entityId: id },
    );
  }
  return entity;
}

function requireField(state: SceneState, name: string): FieldMeta {
  const field = state.fields[name];
  if (!field) {
    const available = Object.keys(state.fields).join('、');
    throw new ToolFailure(
      'NOT_FOUND',
      `字段 ${name} 不存在`,
      `请先调用 field_list 获取真实字段名。可用字段：${available || '（无）'}`,
      { field: name },
    );
  }
  return field;
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolFailure('INVALID_ARG', `${label} 必须是有限数字`, `请为 ${label} 提供数值。`);
  }
  return value;
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ToolFailure('INVALID_ARG', `${label} 必须是布尔值`, `请为 ${label} 传 true 或 false。`);
  }
  return value;
}

function requireAxis(value: unknown): Axis {
  if (typeof value !== 'string' || !(AXES as readonly string[]).includes(value)) {
    throw new ToolFailure('INVALID_ARG', `axis 必须是 x / y / z，收到 ${String(value)}`, '请使用 x、y 或 z。');
  }
  return value as Axis;
}

function requireColormap(value: string): void {
  if (!(COLORMAPS as readonly string[]).includes(value)) {
    throw new ToolFailure(
      'INVALID_ARG',
      `colormap ${value} 不受支持`,
      `colormap 只能是 ${COLORMAPS.join(' / ')}，请先调用 field_list 确认。`,
    );
  }
}

export function applyCommand(state: SceneState, command: Command): SceneState {
  const next = cloneState(state);
  next.revision = state.revision + 1;

  switch (command.type) {
    case 'setVisibility': {
      if (!Array.isArray(command.ids) || command.ids.length === 0) {
        throw new ToolFailure('INVALID_ARG', 'ids 不能为空', '请传入至少一个实体 id。');
      }
      if (command.ids.length > 200) {
        throw new ToolFailure('INVALID_ARG', '单次最多修改 200 个实体', '请分批调用。');
      }
      const visible = requireBoolean(command.visible, 'visible');
      for (const id of new Set(command.ids)) {
        next.entities[id] = { ...requireEntity(state, id), visible };
      }
      break;
    }

    case 'setCamera': {
      if (command.preset !== undefined && !isCameraPreset(command.preset)) {
        throw new ToolFailure(
          'INVALID_ARG',
          `preset ${String(command.preset)} 不受支持`,
          `preset 只能是 ${CAMERA_PRESETS.join(' / ')}。`,
        );
      }
      if (command.target !== undefined) requireEntity(state, command.target);
      if (command.fitAll !== undefined && typeof command.fitAll !== 'boolean') {
        throw new ToolFailure('INVALID_ARG', 'fitAll 必须是布尔值', '请传 true 或 false。');
      }
      const animateMs =
        command.animateMs === undefined ? 0 : requireNumber(command.animateMs, 'animateMs');
      if (animateMs < 0 || animateMs > 600) {
        throw new ToolFailure('INVALID_ARG', 'animateMs 必须在 0–600 之间', '相机动画最长 600ms。');
      }
      next.camera = computeCamera(state, {
        preset: command.preset,
        fitAll: command.fitAll,
        target: command.target,
        animateMs,
      });
      break;
    }

    case 'showField': {
      const field = requireField(state, command.name);
      const visible = command.visible === undefined ? true : requireBoolean(command.visible, 'visible');
      const sameField = next.display.field?.name === command.name;
      const colormap = command.colormap ?? (sameField ? next.display.field!.colormap : 'turbo');
      requireColormap(colormap);

      const range: [number, number] = command.range
        ? [requireNumber(command.range[0], 'range[0]'), requireNumber(command.range[1], 'range[1]')]
        : sameField
          ? [...next.display.field!.range]
          : [field.min, field.max];
      if (range[0] >= range[1]) {
        throw new ToolFailure(
          'INVALID_ARG',
          `range 必须递增，收到 [${range[0]}, ${range[1]}]`,
          `请传 [min, max] 且 min < max，例如 [${field.min}, ${field.max}]。`,
        );
      }

      const component = command.component ?? (sameField ? next.display.field!.component : 'magnitude');
      if (!(FIELD_COMPONENTS as readonly string[]).includes(component)) {
        throw new ToolFailure(
          'INVALID_ARG',
          `component ${component} 不受支持`,
          `component 只能是 ${FIELD_COMPONENTS.join(' / ')}。`,
        );
      }
      if (field.dimension === 1 && component !== 'magnitude') {
        throw new ToolFailure(
          'INVALID_ARG',
          `字段 ${field.name} 是标量，不能选择 ${component} 分量`,
          '标量字段的 component 只能是 magnitude。',
        );
      }

      next.display.field = { name: command.name, colormap, range, component, visible };
      if (!visible && next.display.slice?.enabled) {
        next.display.slice = { ...next.display.slice, enabled: false };
      }
      break;
    }

    case 'setSlice': {
      const enabled = requireBoolean(command.enabled, 'enabled');
      if (!enabled) {
        next.display.slice = next.display.slice
          ? { ...next.display.slice, enabled: false }
          : { enabled: false, axis: 'y', position: 0 };
        break;
      }
      if (!next.display.field || !next.display.field.visible) {
        throw new ToolFailure(
          'PRECONDITION',
          '尚未显示标量场，无法启用剖切面',
          '请先调用 field_show 显示一个场，再调用 slice_set。',
        );
      }
      const axis = command.axis === undefined ? (next.display.slice?.axis ?? 'y') : requireAxis(command.axis);
      const defaultPosition =
        command.axis !== undefined && next.display.slice?.axis !== axis
          ? boundsCenter(state.model.bounds)[axis === 'x' ? 0 : axis === 'y' ? 1 : 2]
          : (next.display.slice?.position ?? 0);
      const position =
        command.position === undefined ? defaultPosition : requireNumber(command.position, 'position');
      const bounds = state.model.bounds;
      const axisIndex = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
      const min = bounds.min[axisIndex];
      const max = bounds.max[axisIndex];
      const eps = 1e-6;
      if (position < min - eps || position > max + eps) {
        throw new ToolFailure(
          'OUT_OF_BOUNDS',
          `剖切位置 ${position} 超出模型 ${axis} 范围`,
          `模型 ${axis} 范围是 [${min.toFixed(3)}, ${max.toFixed(3)}]，请选择范围内的值。`,
          { axis, min, max },
        );
      }
      next.display.slice = { enabled: true, axis, position };
      break;
    }

    case 'configureStreamlines': {
      const enabled = requireBoolean(command.enabled, 'enabled');
      const current = next.display.streamlines;
      const width =
        command.width === undefined ? current.width : requireNumber(command.width, 'width');
      const speed =
        command.speed === undefined ? current.speed : requireNumber(command.speed, 'speed');
      const color = command.color ?? current.color;
      if (width < 0.5 || width > 8) {
        throw new ToolFailure('INVALID_ARG', 'width 必须在 0.5–8 之间', '流线粗细建议 1–3。');
      }
      if (speed < 0 || speed > 20) {
        throw new ToolFailure('INVALID_ARG', 'speed 必须在 0–20 之间', '流线速度建议 0.5–4。');
      }
      if (!HEX_COLOR.test(color)) {
        throw new ToolFailure('INVALID_ARG', `颜色 ${color} 格式不合法`, '请使用 #rrggbb 格式，例如 #0062ff。');
      }
      next.display.streamlines = { enabled, width, speed, color };
      break;
    }

    case 'select': {
      if (!Array.isArray(command.ids)) {
        throw new ToolFailure('INVALID_ARG', 'ids 必须是字符串数组', '请传实体 id 数组。');
      }
      const ids = [...new Set(command.ids)];
      for (const id of ids) requireEntity(state, id);
      next.selection = ids;
      break;
    }

    case 'addProbe': {
      requireEntity(state, command.entityId);
      const field = requireField(state, command.field);
      const value = requireNumber(command.value, 'value');
      if (!isFiniteVec3(command.world)) {
        throw new ToolFailure('INVALID_ARG', 'world 必须是 [x,y,z]', '请提供有限的三维坐标。');
      }
      const duplicate = next.probes.find(
        (probe) =>
          probe.entityId === command.entityId &&
          probe.field === command.field &&
          Math.hypot(
            probe.world[0] - command.world[0],
            probe.world[1] - command.world[1],
            probe.world[2] - command.world[2],
          ) < 1e-4,
      );
      if (duplicate) {
        duplicate.value = value;
      } else {
        next.probes.push({
          id: `probe_${next.revision}_${next.probes.length + 1}`,
          entityId: command.entityId,
          field: command.field,
          world: [...command.world],
          value,
        });
        if (next.probes.length > 50) next.probes.shift();
      }
      void field;
      break;
    }

    case 'setCameraPose': {
      if (!isFiniteVec3(command.position) || !isFiniteVec3(command.target) || !isFiniteVec3(command.up)) {
        throw new ToolFailure('INVALID_ARG', '相机位置/目标/上方向必须是 [x,y,z]', '请提供有限的相机参数。');
      }
      next.camera = {
        preset: null,
        position: [...command.position],
        target: [...command.target],
        up: [...command.up],
      };
      break;
    }

    case 'setBackground': {
      if (!HEX_COLOR.test(command.color)) {
        throw new ToolFailure('INVALID_ARG', `背景色 ${command.color} 格式不合法`, '请使用 #rrggbb 格式。');
      }
      next.display.background = command.color;
      break;
    }

    default: {
      const exhaustive: never = command;
      throw new ToolFailure('INVALID_ARG', `未知命令 ${JSON.stringify(exhaustive)}`, '请使用受支持的场景命令。');
    }
  }

  return next;
}

export function applyCommands(state: SceneState, commands: Command[]): SceneState {
  return commands.reduce(applyCommand, state);
}
