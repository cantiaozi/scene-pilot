import type { Bounds, Entity, EntityId, FieldMeta, SceneState, Vec3 } from '../state/types.js';
import { createInitialState } from '../state/initial.js';
import { clamp, unionBounds } from '../state/vectors.js';

export const SYNTHETIC_MODEL = {
  id: 'synthetic-aircraft',
  name: 'Synthetic Aircraft',
  unit: 'm' as const,
  upAxis: 'Z' as const,
};

export const SYNTHETIC_ENTITIES: Entity[] = [
  {
    id: 'e_fuselage',
    name: 'Fuselage',
    type: 'body',
    visible: true,
    bounds: { min: [-2.4, -0.55, -0.55], max: [2.4, 0.55, 0.55] },
  },
  {
    id: 'e_wing_left',
    name: 'WingLeft',
    type: 'surface',
    visible: true,
    bounds: { min: [-1.0, 0.45, -0.05], max: [1.05, 3.3, 0.24] },
  },
  {
    id: 'e_wing_right',
    name: 'WingRight',
    type: 'surface',
    visible: true,
    bounds: { min: [-1.0, -3.3, -0.05], max: [1.05, -0.45, 0.24] },
  },
  {
    id: 'e_tail',
    name: 'Tail',
    type: 'surface',
    visible: true,
    bounds: { min: [-2.4, -0.08, 0.35], max: [-1.35, 0.08, 1.35] },
  },
];

export const SYNTHETIC_FIELDS: FieldMeta[] = [
  {
    name: 'PressureCoefficient',
    dimension: 1,
    unit: '-',
    min: -1.2,
    max: 1.0,
    attribute: 'a_field_0',
    description: '表面压力系数 Cp',
  },
  {
    name: 'Velocity',
    dimension: 3,
    unit: 'm/s',
    min: 0,
    max: 65,
    attribute: 'a_field_1',
    description: '速度矢量',
  },
  {
    name: 'Temperature',
    dimension: 1,
    unit: 'K',
    min: 285,
    max: 315,
    attribute: 'a_field_2',
    description: '温度',
  },
];

/** Natural-language aliases used by Mock mode to resolve entities deterministically. */
export const SYNTHETIC_ENTITY_ALIASES: Record<EntityId, string[]> = {
  e_fuselage: ['fuselage', 'body', '机身', '机体', '机身主体'],
  e_wing_left: ['wingleft', 'wing', 'leftwing', '机翼', '左翼', '左机翼'],
  e_wing_right: ['wingright', 'wing', 'rightwing', '机翼', '右翼', '右机翼'],
  e_tail: ['tail', '尾翼', '尾段', '垂尾'],
};

export const SYNTHETIC_FIELD_ALIASES: Record<string, string[]> = {
  PressureCoefficient: ['pressure', 'cp', '压力', '压力系数', '压强'],
  Velocity: ['velocity', 'speed', '速度', '流速'],
  Temperature: ['temperature', 'temp', '温度'],
};

function isWing(entityId: string): boolean {
  return entityId === 'e_wing_left' || entityId === 'e_wing_right';
}

export function sampleSyntheticScalar(entityId: string, field: string, point: Vec3): number {
  const [x, y, z] = point;
  if (field === 'PressureCoefficient') {
    const wave = Math.sin(1.6 * x + 0.35) * Math.cos(1.1 * y) * 0.55;
    const wing = isWing(entityId) ? 0.32 * Math.sin(2.4 * (Math.abs(y) - 0.6)) : 0;
    const value = wave - 0.28 * z + wing + 0.05;
    return clamp(value, -1.2, 1.0);
  }
  if (field === 'Temperature') {
    const value = 300 + 7 * Math.sin(0.6 * x + 0.3) - 4 * z + 2 * Math.cos(0.8 * y);
    return clamp(value, 285, 315);
  }
  if (field === 'Velocity') {
    const vector = sampleSyntheticVector(entityId, field, point);
    return Math.hypot(vector[0], vector[1], vector[2]);
  }
  return 0;
}

export function sampleSyntheticVector(entityId: string, field: string, point: Vec3): Vec3 {
  if (field !== 'Velocity') {
    const scalar = sampleSyntheticScalar(entityId, field, point);
    return [scalar, 0, 0];
  }
  const [x, y, z] = point;
  const base = 42 + 6 * Math.cos(0.7 * x) + 3 * Math.sin(1.2 * y);
  const vx = base;
  const vy = 7 * Math.sin(0.8 * x + 0.4) * Math.cos(0.5 * z);
  const vz = 5 * Math.cos(0.9 * y) * Math.sin(0.6 * x);
  return [vx, vy, vz];
}

/** Field values in renderer attribute layout: [value, x, y, z] (scalars replicate). */
export function syntheticFieldAttribute(
  entityId: string,
  field: string,
  point: Vec3,
): [number, number, number, number] {
  if (field === 'Velocity') {
    const [x, y, z] = sampleSyntheticVector(entityId, field, point);
    return [Math.hypot(x, y, z), x, y, z];
  }
  const value = sampleSyntheticScalar(entityId, field, point);
  return [value, value, value, value];
}

export function syntheticModelBounds(): Bounds {
  return unionBounds(SYNTHETIC_ENTITIES.map((entity) => entity.bounds));
}

export function createSyntheticState(): SceneState {
  return createInitialState({
    model: {
      ...SYNTHETIC_MODEL,
      bounds: syntheticModelBounds(),
      triangleCount: 0,
      vertexCount: 0,
    },
    entities: SYNTHETIC_ENTITIES,
    fields: SYNTHETIC_FIELDS,
  });
}

/** Pre-generated streamline segments (pairs of XYZ positions), flowing around the body. */
export function syntheticStreamlinePositions(lineCount = 10, segments = 48): Float32Array {
  const positions: number[] = [];
  for (let line = 0; line < lineCount; line += 1) {
    const theta = (line / lineCount) * Math.PI * 2;
    let prev: Vec3 | null = null;
    for (let step = 0; step <= segments; step += 1) {
      const t = step / segments;
      const x = -2.15 + 4.3 * t;
      const radius = 0.92 + 0.12 * Math.sin(3 * theta + t * 5);
      const twist = x * 0.55;
      const y = radius * Math.cos(theta + twist);
      const z = 0.16 + radius * 0.62 * Math.sin(theta + twist);
      const current: Vec3 = [x, y, z];
      if (prev) positions.push(...prev, ...current);
      prev = current;
    }
  }
  return new Float32Array(positions);
}

export function resolveEntityAlias(state: SceneState, text: string): EntityId[] {
  const lower = text.toLowerCase();
  const matches: EntityId[] = [];
  for (const entity of Object.values(state.entities)) {
    const aliases = SYNTHETIC_ENTITY_ALIASES[entity.id] ?? [];
    if (
      entity.name.toLowerCase().includes(lower) ||
      aliases.some((alias) => lower.includes(alias.toLowerCase()))
    ) {
      matches.push(entity.id);
    }
  }
  return matches;
}
