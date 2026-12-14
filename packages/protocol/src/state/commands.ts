import type {
  Axis,
  CameraPreset,
  ColormapName,
  EntityId,
  FieldComponent,
  FieldName,
  Vec2,
  Vec3,
} from './types.js';

export type Command =
  | { type: 'setVisibility'; ids: EntityId[]; visible: boolean }
  | {
      type: 'setCamera';
      preset?: CameraPreset;
      fitAll?: boolean;
      target?: EntityId;
      animateMs?: number;
    }
  | {
      type: 'showField';
      name: FieldName;
      colormap?: ColormapName;
      range?: [number, number];
      component?: FieldComponent;
      visible?: boolean;
    }
  | { type: 'setSlice'; enabled: boolean; axis?: Axis; position?: number }
  | {
      type: 'configureStreamlines';
      enabled: boolean;
      width?: number;
      speed?: number;
      color?: string;
    }
  | { type: 'select'; ids: EntityId[] }
  | { type: 'addProbe'; entityId: EntityId; field: FieldName; world: Vec3; value: number }
  | { type: 'setCameraPose'; position: Vec3; target: Vec3; up: Vec3 }
  | { type: 'setBackground'; color: string };

export type CommandType = Command['type'];

export interface PickResult {
  entityId: EntityId;
  entityName: string;
  /** Global triangle index in the flattened index buffer. */
  faceIndex: number;
  /** Triangle centroid in world space. */
  worldPoint: Vec3;
  /** Screen point in CSS pixels relative to the canvas. */
  screenPoint: Vec2;
}

export interface ProbeResult {
  entityId: EntityId;
  field: FieldName;
  value: number;
  unit?: string;
  worldPoint: Vec3;
}
