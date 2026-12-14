import type { Digest, Entity, SceneDescribeData, SceneState } from './types.js';
import { roundVec3 } from './vectors.js';

const DIGEST_MAX_ENTITIES = 20;
const DIGEST_MAX_FIELDS = 12;

export interface DigestOptions {
  maxEntities?: number;
}

export function toDigest(state: SceneState, options: DigestOptions = {}): Digest {
  const maxEntities = Math.max(1, options.maxEntities ?? DIGEST_MAX_ENTITIES);
  const allEntities = Object.values(state.entities);
  const entities = allEntities.slice(0, maxEntities).map((entity) => ({
    id: entity.id,
    name: entity.name,
    type: entity.type,
    visible: entity.visible,
  }));
  return {
    revision: state.revision,
    model: {
      id: state.model.id,
      name: state.model.name,
      unit: state.model.unit,
      upAxis: state.model.upAxis,
    },
    entityCount: allEntities.length,
    entities,
    entitiesTruncated: allEntities.length > entities.length,
    fieldCount: Object.keys(state.fields).length,
    fields: Object.values(state.fields)
      .slice(0, DIGEST_MAX_FIELDS)
      .map((field) => {
        const item: Digest['fields'][number] = {
          name: field.name,
          dimension: field.dimension,
          min: field.min,
          max: field.max,
        };
        if (field.unit !== undefined) item.unit = field.unit;
        return item;
      }),
    display: structuredClone(state.display),
    camera: {
      preset: state.camera.preset,
      position: roundVec3(state.camera.position),
      target: roundVec3(state.camera.target),
    },
    selection: [...state.selection],
    probeCount: state.probes.length,
  };
}

export interface DescribeOptions {
  detail?: 'summary' | 'full';
  page?: number;
  pageSize?: number;
}

export function toSceneDescribeData(state: SceneState, options: DescribeOptions = {}): SceneDescribeData {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.floor(options.pageSize ?? 20)));
  const all = Object.values(state.entities);
  const start = (page - 1) * pageSize;
  const entities: Entity[] = all.slice(start, start + pageSize).map((entity) => ({
    ...entity,
    bounds: structuredClone(entity.bounds),
  }));
  return {
    model: structuredClone(state.model),
    entities,
    page,
    pageSize,
    totalEntities: all.length,
    hasMore: start + pageSize < all.length,
    fields: Object.values(state.fields).map((field) => ({ ...field })),
    display: structuredClone(state.display),
    camera: structuredClone(state.camera),
    selection: [...state.selection],
    probeCount: state.probes.length,
  };
}

/** Rough token estimate: JSON characters / 2.6 for mixed Chinese/ASCII payloads. */
export function estimateTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(text.length / 2.6);
}
