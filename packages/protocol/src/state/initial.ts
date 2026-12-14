import type {
  Bounds,
  CameraState,
  Entity,
  FieldMeta,
  ModelMeta,
  SceneState,
  Vec3,
} from './types.js';
import { boundsCenter, boundsRadius, unionBounds } from './vectors.js';

/** Light neutral viewport backdrop used by the light workbench theme. */
export const DEFAULT_BACKGROUND = '#f3f5f5';

export interface InitialStateInput {
  model: Pick<ModelMeta, 'id' | 'name' | 'unit' | 'upAxis'> & { bounds?: Bounds; triangleCount?: number; vertexCount?: number };
  entities: Entity[];
  fields: FieldMeta[];
  camera?: Partial<CameraState>;
}

export function defaultCamera(bounds: Bounds, overrides?: Partial<CameraState>): CameraState {
  const center = boundsCenter(bounds);
  const radius = Math.max(0.5, boundsRadius(bounds));
  const distance = (radius / Math.sin(Math.PI / 8)) * 1.12;
  const dir: Vec3 = [1, 1, 0.78];
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  return {
    preset: 'iso',
    position: [
      center[0] + (dir[0] / len) * distance,
      center[1] + (dir[1] / len) * distance,
      center[2] + (dir[2] / len) * distance,
    ],
    target: center,
    up: [0, 0, 1],
    ...overrides,
  };
}

export function createInitialState(input: InitialStateInput): SceneState {
  const entities: Record<string, Entity> = {};
  for (const entity of input.entities) {
    entities[entity.id] = { ...entity, visible: entity.visible ?? true };
  }
  const fields: Record<string, FieldMeta> = {};
  for (const field of input.fields) {
    fields[field.name] = { ...field };
  }

  const bounds = input.model.bounds ?? unionBounds(input.entities.map((entity) => entity.bounds));
  const model: ModelMeta = {
    id: input.model.id,
    name: input.model.name,
    unit: input.model.unit,
    upAxis: input.model.upAxis,
    bounds,
    triangleCount: input.model.triangleCount ?? 0,
    vertexCount: input.model.vertexCount ?? 0,
  };

  return {
    revision: 0,
    model,
    entities,
    fields,
    display: {
      field: null,
      slice: null,
      streamlines: { enabled: false, width: 1.6, speed: 1, color: '#0062ff' },
      background: DEFAULT_BACKGROUND,
    },
    camera: defaultCamera(bounds, input.camera),
    selection: [],
    probes: [],
  };
}
