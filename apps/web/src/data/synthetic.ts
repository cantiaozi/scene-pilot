import * as THREE from 'three';
import {
  SYNTHETIC_FIELDS,
  SYNTHETIC_MODEL,
  syntheticFieldAttribute,
  syntheticModelBounds,
  syntheticStreamlinePositions,
  type Entity,
  type FieldMeta,
  type ModelMeta,
  type Vec3,
} from '@scenepilot/protocol';
import type { ModelBundle } from '@scenepilot/viewer';

const FUSELAGE_RINGS = 96;
const FUSELAGE_SEGMENTS = 40;
const WING_SPAN = 36;
const WING_CHORD = 22;
const TAIL_SPAN = 18;
const TAIL_CHORD = 16;

function addFieldAttributes(geometry: THREE.BufferGeometry, entityId: string): void {
  const position = geometry.getAttribute('position');
  const count = position.count;
  const data = SYNTHETIC_FIELDS.map(() => new Float32Array(count * 4));
  for (let i = 0; i < count; i += 1) {
    const point: Vec3 = [position.getX(i), position.getY(i), position.getZ(i)];
    SYNTHETIC_FIELDS.forEach((field, fieldIndex) => {
      const [v0, v1, v2, v3] = syntheticFieldAttribute(entityId, field.name, point);
      const target = data[fieldIndex];
      target[i * 4] = v0;
      target[i * 4 + 1] = v1;
      target[i * 4 + 2] = v2;
      target[i * 4 + 3] = v3;
    });
  }
  SYNTHETIC_FIELDS.forEach((field, fieldIndex) => {
    geometry.setAttribute(`a_field_${fieldIndex}`, new THREE.BufferAttribute(data[fieldIndex], 4));
    void field;
  });
}

function buildFuselage(): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < FUSELAGE_RINGS; i += 1) {
    const t = i / (FUSELAGE_RINGS - 1);
    const x = -2.35 + 4.7 * t;
    const envelope = Math.sin(Math.PI * Math.min(1, Math.max(0.001, t))) ** 0.55;
    const radius = 0.53 * envelope;
    for (let j = 0; j < FUSELAGE_SEGMENTS; j += 1) {
      const theta = (j / FUSELAGE_SEGMENTS) * Math.PI * 2;
      positions.push(x, radius * Math.cos(theta), radius * 0.92 * Math.sin(theta));
    }
  }
  for (let i = 0; i < FUSELAGE_RINGS - 1; i += 1) {
    for (let j = 0; j < FUSELAGE_SEGMENTS; j += 1) {
      const next = (j + 1) % FUSELAGE_SEGMENTS;
      const a = i * FUSELAGE_SEGMENTS + j;
      const b = (i + 1) * FUSELAGE_SEGMENTS + j;
      const c = (i + 1) * FUSELAGE_SEGMENTS + next;
      const d = i * FUSELAGE_SEGMENTS + next;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildWing(sign: 1 | -1): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j < WING_SPAN; j += 1) {
    const s = j / (WING_SPAN - 1);
    for (let i = 0; i < WING_CHORD; i += 1) {
      const c = i / (WING_CHORD - 1);
      const y = sign * (0.48 + s * 2.78);
      const leading = 1.02 - 1.3 * s ** 1.15;
      const chord = 1.42 - 0.7 * s;
      const x = leading - chord * c;
      const camber = 0.055 * (1 - 0.5 * s) * Math.sin(Math.PI * c);
      const z = 0.035 + 0.08 * Math.sin(Math.PI * s * 0.6) + camber;
      positions.push(x, y, z);
    }
  }
  for (let j = 0; j < WING_SPAN - 1; j += 1) {
    for (let i = 0; i < WING_CHORD - 1; i += 1) {
      const a = j * WING_CHORD + i;
      const b = j * WING_CHORD + i + 1;
      const c = (j + 1) * WING_CHORD + i + 1;
      const d = (j + 1) * WING_CHORD + i;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function buildTail(): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j < TAIL_SPAN; j += 1) {
    const s = j / (TAIL_SPAN - 1);
    for (let i = 0; i < TAIL_CHORD; i += 1) {
      const c = i / (TAIL_CHORD - 1);
      const z = 0.4 + s * 0.92;
      const leading = -1.4 - s * 0.55;
      const chord = 0.85 - 0.4 * s;
      const x = leading - chord * c;
      const y = 0.032 * Math.sin(Math.PI * c) * Math.sin(Math.PI * s * 0.7);
      positions.push(x, y, z);
    }
  }
  for (let j = 0; j < TAIL_SPAN - 1; j += 1) {
    for (let i = 0; i < TAIL_CHORD - 1; i += 1) {
      const a = j * TAIL_CHORD + i;
      const b = j * TAIL_CHORD + i + 1;
      const c = (j + 1) * TAIL_CHORD + i + 1;
      const d = (j + 1) * TAIL_CHORD + i;
      indices.push(a, c, b, a, d, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function makeEntity(base: Entity): Entity {
  return { ...base, bounds: { min: [...base.bounds.min] as Vec3, max: [...base.bounds.max] as Vec3 } };
}

/**
 * Synthetic data path (ADR-06): programmatic aircraft + analytic fields.
 * Zero downloads, deterministic, CI-friendly.
 */
export function buildSyntheticBundle(): ModelBundle {
  const specs: { entity: Entity; geometry: THREE.BufferGeometry }[] = [
    { entity: makeEntity({ id: 'e_fuselage', name: 'Fuselage', type: 'body', visible: true, bounds: { min: [-2.4, -0.55, -0.55], max: [2.4, 0.55, 0.55] } }), geometry: buildFuselage() },
    {
      entity: makeEntity({ id: 'e_wing_left', name: 'WingLeft', type: 'surface', visible: true, bounds: { min: [-1.0, 0.45, -0.05], max: [1.05, 3.3, 0.24] } }),
      geometry: buildWing(1),
    },
    {
      entity: makeEntity({ id: 'e_wing_right', name: 'WingRight', type: 'surface', visible: true, bounds: { min: [-1.0, -3.3, -0.05], max: [1.05, -0.45, 0.24] } }),
      geometry: buildWing(-1),
    },
    { entity: makeEntity({ id: 'e_tail', name: 'Tail', type: 'surface', visible: true, bounds: { min: [-2.4, -0.08, 0.35], max: [-1.35, 0.08, 1.35] } }), geometry: buildTail() },
  ];

  for (const item of specs) addFieldAttributes(item.geometry, item.entity.id);

  let triangleCount = 0;
  let vertexCount = 0;
  for (const item of specs) {
    const position = item.geometry.getAttribute('position');
    vertexCount += position.count;
    const index = item.geometry.getIndex();
    triangleCount += index ? index.count / 3 : position.count / 3;
  }

  const model: ModelMeta = {
    ...SYNTHETIC_MODEL,
    bounds: syntheticModelBounds(),
    triangleCount,
    vertexCount,
  };

  return {
    model,
    entities: specs,
    fields: SYNTHETIC_FIELDS.map((field: FieldMeta) => ({ ...field })),
    streamlines: syntheticStreamlinePositions(),
  };
}
