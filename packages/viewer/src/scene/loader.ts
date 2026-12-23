import * as THREE from 'three/webgpu';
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

export interface GlbModelSource {
  glb: ArrayBuffer;
  model: { id: string; name: string };
  fields: FieldMeta[];
  /**
   * Logical parts in output order. Each part is matched to a glTF mesh by the
   * node/mesh `extras.entityId`, node name or mesh name (against `id`, then
   * `name`). Names, types and bounds come from these templates; geometry,
   * normals, face ranges and model counts come from the GLB.
   */
  entities: Entity[];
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

function declaredUpAxis(gltf: GLTF): string | null {
  const asset = (gltf.parser.json as { asset?: { extras?: { upAxis?: unknown } } }).asset;
  const upAxis = asset?.extras?.upAxis;
  return typeof upAxis === 'string' ? upAxis : null;
}

/**
 * Load a standalone binary glTF 2.0 asset (no sidecar files). Used by the
 * built-in aircraft: the viewer stays network-free and callers pass the GLB
 * bytes, while field attributes are attached by the app after loading.
 */
export async function loadGlbModel(source: GlbModelSource): Promise<ModelBundle> {
  const gltf: GLTF = await new GLTFLoader().parseAsync(source.glb, '');
  const upAxis = declaredUpAxis(gltf);
  if (upAxis !== null && upAxis !== 'Z') {
    throw new Error(`Unsupported upAxis "${upAxis}": ScenePilot requires Z-up`);
  }

  const meshes = new Map<string, THREE.Mesh>();
  gltf.scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const entityId = (object.userData as { entityId?: unknown }).entityId;
    if (typeof entityId === 'string') meshes.set(entityId, object);
    if (object.name) meshes.set(object.name, object);
  });

  const entities: ModelBundle['entities'] = [];
  let triangleCount = 0;
  let vertexCount = 0;
  for (const template of source.entities) {
    const mesh = meshes.get(template.id) ?? meshes.get(template.name);
    if (!mesh) {
      throw new Error(`GLB model does not contain a mesh for entity "${template.id}" (${template.name})`);
    }
    mesh.updateWorldMatrix(true, false);
    const geometry = mesh.geometry.clone();
    geometry.applyMatrix4(mesh.matrixWorld);
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    const count = geometry.getAttribute('position').count;
    const triangles = geometry.index ? Math.floor(geometry.index.count / 3) : Math.floor(count / 3);
    const entity: Entity = {
      id: template.id,
      name: template.name,
      type: template.type,
      visible: template.visible,
      bounds: {
        min: [...template.bounds.min] as Vec3,
        max: [...template.bounds.max] as Vec3,
      },
      faceRange: [triangleCount, triangleCount + triangles],
    };
    entities.push({ entity, geometry });
    vertexCount += count;
    triangleCount += triangles;
  }

  const model: ModelMeta = {
    id: source.model.id,
    name: source.model.name,
    unit: 'm',
    upAxis: 'Z',
    bounds: unionBounds(entities.map((item) => item.entity.bounds)),
    triangleCount,
    vertexCount,
  };

  return { model, entities, fields: source.fields.map((field) => ({ ...field })) };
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
