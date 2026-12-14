import type { CameraPreset, CameraState, SceneState, Vec3 } from './types.js';
import { boundsCenter, boundsRadius, boundsSize, length, normalize, sub, unionBounds } from './vectors.js';

const FOV_DEG = 45;

const PRESET_DIRECTIONS: Record<CameraPreset, Vec3> = {
  // Camera sits on the positive side of the named axis and looks back at the target.
  // X is forward (nose), Z is up, Y is left. ADR: Z-up convention.
  front: [1, 0, 0],
  back: [-1, 0, 0],
  left: [0, 1, 0],
  right: [0, -1, 0],
  top: [0, 0, 1],
  bottom: [0, 0, -1],
  iso: [1, 1, 0.78],
};

const PRESET_UPS: Record<CameraPreset, Vec3> = {
  front: [0, 0, 1],
  back: [0, 0, 1],
  left: [0, 0, 1],
  right: [0, 0, 1],
  top: [0, 1, 0],
  bottom: [0, 1, 0],
  iso: [0, 0, 1],
};

export function presetDirection(preset: CameraPreset): Vec3 {
  return normalize(PRESET_DIRECTIONS[preset]);
}

export function presetUp(preset: CameraPreset): Vec3 {
  return [...PRESET_UPS[preset]] as Vec3;
}

export function isCameraPreset(value: unknown): value is CameraPreset {
  return typeof value === 'string' && value in PRESET_DIRECTIONS;
}

function visibleBounds(state: SceneState): ReturnType<typeof unionBounds> {
  const bounds = Object.values(state.entities)
    .filter((entity) => entity.visible)
    .map((entity) => entity.bounds);
  return bounds.length > 0 ? unionBounds(bounds) : state.model.bounds;
}

function distanceToFit(radius: number): number {
  const halfFov = (FOV_DEG * Math.PI) / 360;
  return (radius / Math.sin(halfFov)) * 1.12;
}

export interface CameraOptions {
  preset?: CameraPreset;
  fitAll?: boolean;
  target?: string;
  animateMs?: number;
}

/**
 * Pure camera solver. Called by the reducer so that the state's camera is always
 * the authoritative value the renderer projects.
 */
export function computeCamera(state: SceneState, options: CameraOptions): CameraState {
  const current = state.camera;
  const fitBounds = visibleBounds(state);

  let target: Vec3;
  if (options.target !== undefined) {
    const entity = state.entities[options.target];
    if (!entity) {
      target = boundsCenter(fitBounds);
    } else {
      target = boundsCenter(entity.bounds);
    }
  } else if (options.fitAll) {
    target = boundsCenter(fitBounds);
  } else {
    target = [...current.target] as Vec3;
  }

  const direction = options.preset
    ? presetDirection(options.preset)
    : normalize(sub(current.position, current.target));

  const currentDistance = Math.max(0.01, length(sub(current.position, current.target)));
  const radius = Math.max(boundsRadius(fitBounds), boundsRadius(state.model.bounds));
  const distance =
    options.fitAll || options.preset === 'iso'
      ? Math.max(distanceToFit(radius), radius * 1.5)
      : currentDistance;

  const up = options.preset ? presetUp(options.preset) : ([...current.up] as Vec3);

  const next: CameraState = {
    preset: options.preset ?? current.preset,
    position: [
      target[0] + direction[0] * distance,
      target[1] + direction[1] * distance,
      target[2] + direction[2] * distance,
    ],
    target,
    up,
  };
  if (options.animateMs !== undefined && options.animateMs > 0) {
    next.animateMs = Math.min(600, Math.round(options.animateMs));
  }
  return next;
}

export function modelRadius(state: SceneState): number {
  const size = boundsSize(state.model.bounds);
  return Math.hypot(size[0], size[1], size[2]) / 2;
}
