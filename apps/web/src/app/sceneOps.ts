import {
  CAPTURE_SIZES,
  ToolFailure,
  toDigest,
  toSceneDescribeData,
  type Axis,
  type CameraPreset,
  type ColormapName,
  type Entity,
  type FieldComponent,
  type SceneState,
  type ToolImage,
} from '@scenepilot/protocol';
import { nextFrames, type Viewer } from '@scenepilot/viewer';
import type { SceneStore } from '../store/sceneStore.js';
import { createComputerOps } from './computerOps.js';

export interface SceneOpContext {
  viewer: Viewer;
  store: SceneStore;
}

type Args = Record<string, unknown>;

function asRecord(args: unknown): Args {
  return typeof args === 'object' && args !== null ? (args as Args) : {};
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function presetArray(value: unknown): CameraPreset[] {
  return stringArray(value) as CameraPreset[];
}

async function settle(viewer: Viewer): Promise<void> {
  await viewer.waitForCamera();
  await nextFrames(2);
}

function finish(store: SceneStore, data: unknown): { data: unknown; digest: ReturnType<typeof toDigest>; revision: number } {
  const state = store.getState();
  return { data, digest: toDigest(state), revision: state.revision };
}

function findEntities(state: SceneState, args: Args): Entity[] {
  const nameLike = typeof args.nameLike === 'string' ? args.nameLike.toLowerCase() : null;
  const type = typeof args.type === 'string' ? args.type : null;
  const field = typeof args.field === 'string' ? args.field : null;
  if (!nameLike && !type && !field) {
    throw new ToolFailure('INVALID_ARG', 'scene_find 至少需要一个条件', '请提供 nameLike、type 或 field。');
  }
  if (field && !state.fields[field]) {
    throw new ToolFailure(
      'NOT_FOUND',
      `字段 ${field} 不存在`,
      `可用字段：${Object.keys(state.fields).join('、')}。请先调用 field_list。`,
    );
  }
  return Object.values(state.entities)
    .filter((entity) => {
      if (nameLike && !entity.name.toLowerCase().includes(nameLike)) return false;
      if (type && entity.type !== type) return false;
      return true;
    })
    .slice(0, 20);
}

function captureImage(result: { data: string; width: number; height: number }): ToolImage {
  return { mimeType: 'image/png', data: result.data, width: result.width, height: result.height };
}

/**
 * Executes bridge ops against the real scene store + viewer. Mirrors the
 * 12-tool contract; all validation remains in the pure reducer.
 */
export function createSceneOps(context: SceneOpContext) {
  const { viewer, store } = context;
  const computerOps = createComputerOps({ viewer, store });

  return async (op: string, rawArgs: unknown): Promise<unknown> => {
    const args = asRecord(rawArgs);
    const state = store.getState();

    switch (op) {
      case '__ping':
        return { pong: true, at: Date.now() };

      case '__cua':
        return computerOps(args);

      case '__snapshot':
        return { state: structuredClone(state), digest: toDigest(state) };

      case '__restore': {
        const snapshot = args.state as SceneState | undefined;
        if (!snapshot || typeof snapshot !== 'object' || !snapshot.entities) {
          throw new ToolFailure('INVALID_ARG', '快照格式不合法', '请传 __snapshot 返回的 state。');
        }
        await store.replaceState(snapshot);
        await settle(viewer);
        return finish(store, { restored: true });
      }

      case '__capture': {
        const size = args.size;
        let width: number = CAPTURE_SIZES.check.width;
        let height: number = CAPTURE_SIZES.check.height;
        if (size === 'preview') {
          width = CAPTURE_SIZES.preview.width;
          height = CAPTURE_SIZES.preview.height;
        } else if (size === 'export') {
          width = CAPTURE_SIZES.export.width;
          height = CAPTURE_SIZES.export.height;
        } else if (typeof size === 'object' && size !== null) {
          const record = size as Args;
          width = numberOr(record.width, width);
          height = numberOr(record.height, height);
        }
        const png = await viewer.capturePng({ width, height });
        return { image: captureImage(png), width: png.width, height: png.height, digest: toDigest(store.getState()) };
      }

      case '__await_frame': {
        await settle(viewer);
        return finish(store, { ok: true });
      }

      case '__pick': {
        const x = numberOr(args.x, -1);
        const y = numberOr(args.y, -1);
        return { pick: await viewer.pick(x, y) };
      }

      case 'scene_describe': {
        const detail = args.detail === 'full' ? 'full' : 'summary';
        const page = typeof args.page === 'number' ? args.page : 1;
        return finish(store, toSceneDescribeData(state, { detail, page }));
      }

      case 'scene_find': {
        const matches = findEntities(state, args);
        return finish(store, {
          ids: matches.map((entity) => entity.id),
          matches: matches.map((entity) => ({
            id: entity.id,
            name: entity.name,
            type: entity.type,
            visible: entity.visible,
            bounds: entity.bounds,
          })),
          total: matches.length,
        });
      }

      case 'scene_set_visibility': {
        const ids = stringArray(args.ids);
        await store.dispatch({ type: 'setVisibility', ids, visible: args.visible === true });
        await settle(viewer);
        return finish(store, { ids, visible: args.visible === true });
      }

      case 'camera_set': {
        const preset = typeof args.preset === 'string' ? (args.preset as CameraPreset) : undefined;
        const target = typeof args.target === 'string' ? args.target : undefined;
        const fitAll = typeof args.fitAll === 'boolean' ? args.fitAll : undefined;
        await store.dispatch({
          type: 'setCamera',
          ...(preset ? { preset } : {}),
          ...(target ? { target } : {}),
          ...(fitAll !== undefined ? { fitAll } : {}),
        });
        await settle(viewer);
        const next = store.getState();
        return finish(store, { camera: next.camera, preset: next.camera.preset });
      }

      case 'camera_animate': {
        const preset = typeof args.preset === 'string' ? (args.preset as CameraPreset) : undefined;
        const target = typeof args.target === 'string' ? args.target : undefined;
        const durationMs = Math.min(600, Math.max(0, numberOr(args.durationMs, 400)));
        await store.dispatch({
          type: 'setCamera',
          ...(preset ? { preset } : {}),
          ...(target ? { target } : {}),
          animateMs: durationMs,
        });
        await settle(viewer);
        return finish(store, { camera: store.getState().camera, durationMs });
      }

      case 'field_list': {
        if (typeof args.scope === 'string' && !state.entities[args.scope]) {
          throw new ToolFailure('NOT_FOUND', `实体 ${args.scope} 不存在`, '请先调用 scene_describe。');
        }
        return finish(
          store,
          Object.values(state.fields).map((field) => ({
            name: field.name,
            dimension: field.dimension,
            min: field.min,
            max: field.max,
            unit: field.unit ?? '',
            description: field.description ?? '',
          })),
        );
      }

      case 'field_show': {
        if (typeof args.name !== 'string') {
          throw new ToolFailure('INVALID_ARG', 'name 必须是字段名', '请先调用 field_list。');
        }
        await store.dispatch({
          type: 'showField',
          name: args.name,
          ...(typeof args.colormap === 'string' ? { colormap: args.colormap as ColormapName } : {}),
          ...(Array.isArray(args.range) ? { range: args.range as [number, number] } : {}),
          ...(typeof args.component === 'string' ? { component: args.component as FieldComponent } : {}),
          ...(typeof args.visible === 'boolean' ? { visible: args.visible } : {}),
        });
        await settle(viewer);
        return finish(store, { field: store.getState().display.field });
      }

      case 'slice_set': {
        await store.dispatch({
          type: 'setSlice',
          enabled: args.enabled === true,
          ...(typeof args.axis === 'string' ? { axis: args.axis as Axis } : {}),
          ...(typeof args.position === 'number' ? { position: args.position } : {}),
        });
        await settle(viewer);
        return finish(store, { slice: store.getState().display.slice });
      }

      case 'streamlines_configure': {
        await store.dispatch({
          type: 'configureStreamlines',
          enabled: args.enabled === true,
          ...(typeof args.width === 'number' ? { width: args.width } : {}),
          ...(typeof args.speed === 'number' ? { speed: args.speed } : {}),
          ...(typeof args.color === 'string' ? { color: args.color } : {}),
        });
        await settle(viewer);
        return finish(store, { streamlines: store.getState().display.streamlines });
      }

      case 'probe_query': {
        const entityId = typeof args.entityId === 'string' ? args.entityId : '';
        const field = typeof args.field === 'string' ? args.field : '';
        const screenPoint = Array.isArray(args.screenPoint) && args.screenPoint.length === 2
          ? { x: numberOr(args.screenPoint[0], 0), y: numberOr(args.screenPoint[1], 0) }
          : undefined;
        const probe = await viewer.probe(entityId, field, screenPoint);
        if (!probe) {
          throw new ToolFailure(
            'NOT_FOUND',
            `无法在 ${entityId || '(空)'} 上读取字段 ${field || '(空)'}`,
            '请确认实体与字段存在，并先显示该场。',
          );
        }
        await store.dispatch({
          type: 'addProbe',
          entityId: probe.entityId,
          field: probe.field,
          world: probe.worldPoint,
          value: probe.value,
        });
        await nextFrames(1);
        return finish(store, probe);
      }

      case 'view_capture': {
        const width = numberOr(args.width, 1280);
        const height = numberOr(args.height, 960);
        const views = presetArray(args.views);
        const png = await viewer.capturePng({ width, height, ...(views.length > 0 ? { views } : {}) });
        const next = store.getState();
        return {
          data: {
            width: png.width,
            height: png.height,
            views: views.length > 0 ? views : null,
          },
          image: captureImage(png),
          digest: toDigest(next),
          revision: next.revision,
        };
      }

      case 'report_compose':
        throw new ToolFailure(
          'PRECONDITION',
          'report_compose 由服务端合成，不应直接下发到浏览器',
          '请通过 MCP 工具或对话面板调用 report_compose。',
        );

      case '__chat':
        throw new ToolFailure(
          'INTERNAL',
          '对话请求由 Bridge 服务端处理',
          '请通过 /__chat 请求发送对话。',
        );

      default:
        throw new ToolFailure(
          'INVALID_ARG',
          `未知操作 ${op}`,
          '浏览器只接受 12 个工具 op 与内部 __op。',
        );
    }
  };
}
