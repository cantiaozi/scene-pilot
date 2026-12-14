import {
  CAPTURE_SIZES,
  ToolFailure,
  applyCommand,
  boundsCenter,
  createSyntheticState,
  sampleSyntheticScalar,
  toDigest,
  toSceneDescribeData,
  type SceneState,
  type ToolImage,
} from '@scenepilot/protocol';
import type { BridgePort, BridgeRequestOptions } from '@scenepilot/mcp-server';

export interface CaptureRecord {
  width: number;
  height: number;
  views?: string[] | null;
  explicit: boolean;
}

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeImage(width: number, height: number): ToolImage {
  return { mimeType: 'image/png', data: TINY_PNG, width, height };
}

function asRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
}

/**
 * In-memory implementation of the browser contract. It reuses the exact same
 * pure reducer and tool runtime as production, only the pixels are fake.
 * This is the "system evaluation" layer from ARCHITECTURE §13.2.
 */
export class SimulatedBridge implements BridgePort {
  private state: SceneState;
  readonly captures: CaptureRecord[] = [];
  readonly ops: string[] = [];

  constructor(initial: SceneState = createSyntheticState()) {
    this.state = initial;
  }

  getState(): SceneState {
    return this.state;
  }

  isConnected(): boolean {
    return true;
  }

  private finish(data: unknown): { data: unknown; digest: ReturnType<typeof toDigest>; revision: number } {
    return { data, digest: toDigest(this.state), revision: this.state.revision };
  }

  async request<T = unknown>(op: string, rawArgs: unknown, _options?: BridgeRequestOptions): Promise<T> {
    this.ops.push(op);
    await sleep(2);
    const args = asRecord(rawArgs);
    const result = this.dispatch(op, args);
    return result as T;
  }

  private dispatch(op: string, args: Record<string, unknown>): unknown {
    switch (op) {
      case '__ping':
        return { pong: true, at: Date.now() };

      case '__snapshot':
        return { state: structuredClone(this.state), digest: toDigest(this.state) };

      case '__restore': {
        const snapshot = args.state as SceneState | undefined;
        if (!snapshot || typeof snapshot !== 'object' || !snapshot.entities) {
          throw new ToolFailure('INVALID_ARG', '快照格式不合法', '请传 __snapshot 返回的 state。');
        }
        this.state = structuredClone(snapshot);
        return this.finish({ restored: true });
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
        }
        return { image: fakeImage(width, height), width, height, digest: toDigest(this.state) };
      }

      case '__await_frame':
        return this.finish({ ok: true });

      case '__pick':
        return { pick: null };

      case 'scene_describe': {
        const detail = args.detail === 'full' ? 'full' : 'summary';
        const page = typeof args.page === 'number' ? args.page : 1;
        return this.finish(toSceneDescribeData(this.state, { detail, page }));
      }

      case 'scene_find': {
        const nameLike = typeof args.nameLike === 'string' ? args.nameLike.toLowerCase() : null;
        const type = typeof args.type === 'string' ? args.type : null;
        const field = typeof args.field === 'string' ? args.field : null;
        if (!nameLike && !type && !field) {
          throw new ToolFailure('INVALID_ARG', 'scene_find 至少需要一个条件', '请提供 nameLike、type 或 field。');
        }
        if (field && !this.state.fields[field]) {
          throw new ToolFailure('NOT_FOUND', `字段 ${field} 不存在`, '请先调用 field_list。');
        }
        const matches = Object.values(this.state.entities)
          .filter((entity) => {
            if (nameLike && !entity.name.toLowerCase().includes(nameLike)) return false;
            if (type && entity.type !== type) return false;
            return true;
          })
          .slice(0, 20);
        return this.finish({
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
        const ids = Array.isArray(args.ids)
          ? args.ids.filter((id): id is string => typeof id === 'string')
          : [];
        this.state = applyCommand(this.state, {
          type: 'setVisibility',
          ids,
          visible: args.visible === true,
        });
        return this.finish({ ids, visible: args.visible === true });
      }

      case 'camera_set': {
        this.state = applyCommand(this.state, {
          type: 'setCamera',
          ...(typeof args.preset === 'string' ? { preset: args.preset as never } : {}),
          ...(typeof args.target === 'string' ? { target: args.target } : {}),
          ...(typeof args.fitAll === 'boolean' ? { fitAll: args.fitAll } : {}),
        });
        return this.finish({ camera: this.state.camera, preset: this.state.camera.preset });
      }

      case 'camera_animate': {
        const durationMs = typeof args.durationMs === 'number' ? args.durationMs : 400;
        this.state = applyCommand(this.state, {
          type: 'setCamera',
          ...(typeof args.preset === 'string' ? { preset: args.preset as never } : {}),
          ...(typeof args.target === 'string' ? { target: args.target } : {}),
          animateMs: durationMs,
        });
        return this.finish({ camera: this.state.camera, durationMs });
      }

      case 'field_list':
        if (typeof args.scope === 'string' && !this.state.entities[args.scope]) {
          throw new ToolFailure('NOT_FOUND', `实体 ${args.scope} 不存在`, '请先调用 scene_describe。');
        }
        return this.finish(
          Object.values(this.state.fields).map((field) => ({
            name: field.name,
            dimension: field.dimension,
            min: field.min,
            max: field.max,
            unit: field.unit ?? '',
            description: field.description ?? '',
          })),
        );

      case 'field_show': {
        this.state = applyCommand(this.state, {
          type: 'showField',
          name: String(args.name ?? ''),
          ...(typeof args.colormap === 'string' ? { colormap: args.colormap as never } : {}),
          ...(Array.isArray(args.range) ? { range: args.range as [number, number] } : {}),
          ...(typeof args.component === 'string' ? { component: args.component as never } : {}),
          ...(typeof args.visible === 'boolean' ? { visible: args.visible } : {}),
        });
        return this.finish({ field: this.state.display.field });
      }

      case 'slice_set': {
        this.state = applyCommand(this.state, {
          type: 'setSlice',
          enabled: args.enabled === true,
          ...(typeof args.axis === 'string' ? { axis: args.axis as never } : {}),
          ...(typeof args.position === 'number' ? { position: args.position } : {}),
        });
        return this.finish({ slice: this.state.display.slice });
      }

      case 'streamlines_configure': {
        this.state = applyCommand(this.state, {
          type: 'configureStreamlines',
          enabled: args.enabled === true,
          ...(typeof args.width === 'number' ? { width: args.width } : {}),
          ...(typeof args.speed === 'number' ? { speed: args.speed } : {}),
          ...(typeof args.color === 'string' ? { color: args.color } : {}),
        });
        return this.finish({ streamlines: this.state.display.streamlines });
      }

      case 'probe_query': {
        const entityId = typeof args.entityId === 'string' ? args.entityId : '';
        const field = typeof args.field === 'string' ? args.field : '';
        const entity = this.state.entities[entityId];
        const meta = this.state.fields[field];
        if (!entity || !meta) {
          throw new ToolFailure('NOT_FOUND', `实体 ${entityId} 或字段 ${field} 不存在`, '请先调用 scene_describe。');
        }
        const world = boundsCenter(entity.bounds);
        const value = Math.round(sampleSyntheticScalar(entityId, field, world) * 10000) / 10000;
        this.state = applyCommand(this.state, {
          type: 'addProbe',
          entityId,
          field,
          world,
          value,
        });
        return this.finish({
          entityId,
          field,
          value,
          unit: meta.unit ?? '',
          worldPoint: world,
        });
      }

      case 'view_capture': {
        const width = typeof args.width === 'number' ? args.width : 1280;
        const height = typeof args.height === 'number' ? args.height : 960;
        const views = Array.isArray(args.views)
          ? args.views.filter((view): view is string => typeof view === 'string')
          : null;
        this.captures.push({ width, height, views, explicit: true });
        return {
          data: { width, height, views: views ?? null },
          image: fakeImage(width, height),
          digest: toDigest(this.state),
          revision: this.state.revision,
        };
      }

      case 'report_compose':
        throw new ToolFailure(
          'PRECONDITION',
          'report_compose 由服务端 ToolRuntime 合成',
          '请通过 MCP 工具调用 report_compose。',
        );

      default:
        throw new ToolFailure('INVALID_ARG', `模拟 Bridge 不支持 op ${op}`, '请检查工具名。');
    }
  }
}
