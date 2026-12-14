import type {
  CaptureView,
  ColormapName,
  FieldComponent,
  CameraPreset,
  Axis,
} from '../version.js';

export type EntityId = string;
export type FieldName = string;

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export interface Bounds {
  min: Vec3;
  max: Vec3;
}

export type EntityType = 'body' | 'surface' | 'component' | 'other';

export interface Entity {
  id: EntityId;
  name: string;
  type: EntityType;
  visible: boolean;
  bounds: Bounds;
  /** Inclusive-exclusive triangle range in the flattened index buffer. */
  faceRange?: [number, number];
}

export interface FieldMeta {
  name: FieldName;
  dimension: 1 | 3;
  unit?: string;
  min: number;
  max: number;
  /** glTF custom attribute name, e.g. a_field_0. */
  attribute?: string;
  description?: string;
}

export interface ModelMeta {
  id: string;
  name: string;
  unit: 'm';
  upAxis: 'Z';
  bounds: Bounds;
  triangleCount: number;
  vertexCount: number;
}

export interface DisplayFieldState {
  name: FieldName;
  colormap: ColormapName;
  range: [number, number];
  component: FieldComponent;
  visible: boolean;
}

export interface DisplaySliceState {
  enabled: boolean;
  axis: Axis;
  position: number;
}

export interface DisplayStreamlinesState {
  enabled: boolean;
  width: number;
  speed: number;
  color: string;
}

export interface DisplayState {
  field: DisplayFieldState | null;
  slice: DisplaySliceState | null;
  streamlines: DisplayStreamlinesState;
  background: string;
}

export interface CameraState {
  preset: CameraPreset | null;
  position: Vec3;
  target: Vec3;
  up: Vec3;
  /** Transient hint for the renderer; excluded from the digest. */
  animateMs?: number;
}

export interface Probe {
  id: string;
  entityId: EntityId;
  field: FieldName;
  world: Vec3;
  value: number;
}

export interface SceneState {
  revision: number;
  model: ModelMeta;
  entities: Record<EntityId, Entity>;
  fields: Record<FieldName, FieldMeta>;
  display: DisplayState;
  camera: CameraState;
  selection: EntityId[];
  probes: Probe[];
}

/** Compact state summary handed to the model (token budget: <= 200 tokens for small scenes). */
export interface Digest {
  revision: number;
  model: { id: string; name: string; unit: string; upAxis: string };
  entityCount: number;
  entities: { id: EntityId; name: string; type: EntityType; visible: boolean }[];
  entitiesTruncated: boolean;
  fieldCount: number;
  fields: { name: string; dimension: 1 | 3; unit?: string; min: number; max: number }[];
  display: {
    field: DisplayFieldState | null;
    slice: DisplaySliceState | null;
    streamlines: DisplayStreamlinesState;
    background: string;
  };
  camera: { preset: CameraPreset | null; position: Vec3; target: Vec3 };
  selection: EntityId[];
  probeCount: number;
}

/** Data returned by scene_describe (paged for token budget). */
export interface SceneDescribeData {
  model: ModelMeta;
  entities: Entity[];
  page: number;
  pageSize: number;
  totalEntities: number;
  hasMore: boolean;
  fields: FieldMeta[];
  display: DisplayState;
  camera: CameraState;
  selection: EntityId[];
  probeCount: number;
}

export type { CaptureView, ColormapName, FieldComponent, CameraPreset, Axis };
