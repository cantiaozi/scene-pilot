import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  unionBounds,
  type Bounds,
  type Entity,
  type EntityType,
  type FieldMeta,
  type ModelMeta,
  type Vec3,
} from '@scenepilot/protocol';
import type { ModelBundle } from '../types.js';

export interface SceneMetaNode {
  entityId: string;
  name: string;
  type: EntityType;
  mesh?: number;
  node?: string;
  faceRange?: [number, number];
  bounds?: Bounds;
}

export interface SceneMetaFile {
  version: number;
  unit: string;
  upAxis: string;
  nodes: SceneMetaNode[];
}

export interface FieldsFileField {
  name: string;
  attribute: string;
  dimension: 1 | 3;
  unit?: string;
  min: number;
  max: number;
  /** Byte offset of the field block inside fields.bin. */
  offset: number;
  /** Byte stride of one component (typically 4). */
  stride: number;
}

export interface FieldsFile {
  version: number;
  vertexCount: number;
  fields: FieldsFileField[];
}

export interface GltfBundleSource {
  glb: ArrayBuffer;
  meta: SceneMetaFile;
  fields: FieldsFile;
  fieldsBin: ArrayBuffer;
  model: { id: string; name: string };
}

function readComponent(data: Float32Array, field: FieldsFileField, vertexIndex: number, component: number): number {
  const offsetBytes = field.offset + (vertexIndex * field.dimension + component) * field.stride;
  const index = offsetBytes / 4;
  return Number.isFinite(data[index]) ? data[index] : 0;
}

function toFieldMeta(field: FieldsFileField): FieldMeta {
  return {
    name: field.name,
    dimension: field.dimension,
    unit: field.unit,
    min: field.min,
    max: field.max,
    attribute: field.attribute,
  };
}

/**
 * Load a public glTF 2.0 + sidecar JSON bundle (PRD FR-01 / ARCHITECTURE §5).
 * The viewer stays network-free: callers fetch the files and pass ArrayBuffers.
 */
export async function loadGltfBundle(source: GltfBundleSource): Promise<ModelBundle> {
  if (source.meta.upAxis !== 'Z') {
    throw new Error(`Unsupported upAxis "${source.meta.upAxis}": ScenePilot requires Z-up`);
  }
  const gltf: GLTF = await new GLTFLoader().parseAsync(source.glb, '');
  const meshesByIndex = new Map<number, THREE.Mesh>();
  const meshesByName = new Map<string, THREE.Mesh>();
  gltf.scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    meshesByName.set(object.name, object);
    const association = gltf.parser.associations.get(object);
    const meshIndex = association && 'meshes' in association ? association.meshes : undefined;
    if (typeof meshIndex === 'number') meshesByIndex.set(meshIndex, object);
  });

  const fieldData = new Float32Array(source.fieldsBin);
  const fields = source.fields.fields.slice(0, 4).map(toFieldMeta);
  const entities: ModelBundle['entities'] = [];
  let vertexOffset = 0;
  let triangleOffset = 0;
  let totalTriangles = 0;

  for (const node of source.meta.nodes) {
    const mesh =
      (typeof node.mesh === 'number' ? meshesByIndex.get(node.mesh) : undefined) ??
      (node.node ? meshesByName.get(node.node) : undefined);
    if (!mesh) {
      throw new Error(`scene.meta.json node ${node.entityId} does not match any glTF mesh`);
    }
    mesh.updateWorldMatrix(true, false);
    const geometry = mesh.geometry.clone();
    geometry.applyMatrix4(mesh.matrixWorld);
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    const vertexCount = geometry.getAttribute('position').count;
    source.fields.fields.slice(0, 4).forEach((fieldJson, fieldIndex) => {
      const values = new Float32Array(vertexCount * 4);
      for (let i = 0; i < vertexCount; i += 1) {
        const global = vertexOffset + i;
        if (fieldJson.dimension === 1) {
          const value = readComponent(fieldData, fieldJson, global, 0);
          values[i * 4] = value;
          values[i * 4 + 1] = value;
          values[i * 4 + 2] = value;
          values[i * 4 + 3] = value;
        } else {
          const x = readComponent(fieldData, fieldJson, global, 0);
          const y = readComponent(fieldData, fieldJson, global, 1);
          const z = readComponent(fieldData, fieldJson, global, 2);
          values[i * 4] = Math.hypot(x, y, z);
          values[i * 4 + 1] = x;
          values[i * 4 + 2] = y;
          values[i * 4 + 3] = z;
        }
      }
      geometry.setAttribute(`a_field_${fieldIndex}`, new THREE.BufferAttribute(values, 4));
    });

    const triangles = geometry.index ? Math.floor(geometry.index.count / 3) : Math.floor(vertexCount / 3);
    const computedBounds: Bounds = geometry.boundingBox
      ? {
          min: [geometry.boundingBox.min.x, geometry.boundingBox.min.y, geometry.boundingBox.min.z],
          max: [geometry.boundingBox.max.x, geometry.boundingBox.max.y, geometry.boundingBox.max.z],
        }
      : { min: [-1, -1, -1], max: [1, 1, 1] };
    const entity: Entity = {
      id: node.entityId,
      name: node.name,
      type: node.type,
      visible: true,
      bounds: node.bounds ?? computedBounds,
      faceRange: node.faceRange ?? [triangleOffset, triangleOffset + triangles],
    };
    entities.push({ entity, geometry });
    vertexOffset += vertexCount;
    triangleOffset += triangles;
    totalTriangles += triangles;
  }

  const model: ModelMeta = {
    id: source.model.id,
    name: source.model.name,
    unit: 'm',
    upAxis: 'Z',
    bounds: unionBounds(entities.map((item) => item.entity.bounds)),
    triangleCount: totalTriangles,
    vertexCount: vertexOffset,
  };

  return { model, entities, fields };
}

export function isSceneMetaFile(value: unknown): value is SceneMetaFile {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as SceneMetaFile).nodes) &&
    (value as SceneMetaFile).nodes.every(
      (node) => typeof node.entityId === 'string' && typeof node.name === 'string',
    )
  );
}

export function isFieldsFile(value: unknown): value is FieldsFile {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as FieldsFile).vertexCount === 'number' &&
    Array.isArray((value as FieldsFile).fields)
  );
}

export function boundsToVec3(bounds: Bounds): Vec3 {
  return [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
}
