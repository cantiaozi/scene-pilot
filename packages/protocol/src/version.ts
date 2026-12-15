export const APP_NAME = 'ScenePilot';
export const APP_VERSION = '0.2.0';
export const PROTOCOL_VERSION = 1;

/** Scene conventions. Z-up, meters, CCW, sRGB output. */
export const UP_AXIS = 'Z' as const;
export const UNIT = 'm' as const;

export const COLORMAPS = ['turbo', 'viridis', 'coolwarm', 'grayscale'] as const;
export type ColormapName = (typeof COLORMAPS)[number];

export const CAMERA_PRESETS = ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso'] as const;
export type CameraPreset = (typeof CAMERA_PRESETS)[number];

/** Views allowed in multi-view capture / reports (subset of presets, per PRD tool contract). */
export const CAPTURE_VIEWS = ['front', 'top', 'left', 'iso'] as const;
export type CaptureView = (typeof CAPTURE_VIEWS)[number];

export const FIELD_COMPONENTS = ['magnitude', 'x', 'y', 'z'] as const;
export type FieldComponent = (typeof FIELD_COMPONENTS)[number];

export const AXES = ['x', 'y', 'z'] as const;
export type Axis = (typeof AXES)[number];

export const BRIDGE_DEFAULT_PORT = 8765;
export const MAX_AGENT_STEPS = 12;
export const MAX_LLM_CALLS = 8;
/** Longer budget for browser computer-use loops (each action returns a screenshot). */
export const MAX_CUA_AGENT_STEPS = 24;
export const MAX_CUA_LLM_CALLS = 16;
export const MAX_RETRIES_PER_STEP = 2;
export const DEFAULT_PAGE_SIZE = 20;

/** Screenshot tiers (ADR-08). */
export const CAPTURE_SIZES = {
  check: { width: 512, height: 384 },
  preview: { width: 1024, height: 768 },
  export: { width: 1920, height: 1080 },
} as const;
