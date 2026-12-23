import type { BufferGeometry } from 'three/webgpu';
import type { CameraPreset, Entity, FieldMeta, ModelMeta, PickResult } from '@scenepilot/protocol';

export interface EntityMesh {
  entity: Entity;
  geometry: BufferGeometry;
}

/** Renderer input: plain geometry + field attributes, no app/store dependencies. */
export interface ModelBundle {
  model: ModelMeta;
  entities: EntityMesh[];
  fields: FieldMeta[];
  /** Flat pairs of XYZ positions for pre-generated streamlines. */
  streamlines?: Float32Array;
}

export interface ViewerStats {
  fps: number;
  drawCalls: number;
  triangles: number;
  lines: number;
  textures: number;
  geometries: number;
}

export type RendererBackend = 'webgpu' | 'webgl';

export interface ViewerOptions {
  background?: string;
  /**
   * Renderer preference. `auto` (default) prefers WebGPU and falls back to the
   * WebGL2 backend automatically. `webgl` forces the fallback, for QA/tests.
   */
  forceBackend?: 'auto' | 'webgl';
  onStats?: (stats: ViewerStats) => void;
  onCameraChange?: (pose: { position: [number, number, number]; target: [number, number, number]; up: [number, number, number] }) => void;
  onPick?: (pick: PickResult | null) => void;
  /** Fired when the pointer enters/leaves a part, or the highlight is cleared. */
  onHover?: (entityId: string | null) => void;
}

export interface CaptureOptions {
  width?: number;
  height?: number;
  views?: CameraPreset[];
}

export interface CaptureResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
}

export interface PngCapture {
  data: string;
  width: number;
  height: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface Vector3Like {
  x: number;
  y: number;
  z: number;
}
