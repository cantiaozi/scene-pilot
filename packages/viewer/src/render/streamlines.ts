import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import type { LineSegments2 } from 'three/examples/jsm/lines/webgpu/LineSegments2.js';
import { LineSegments2 as LineSegments2Class } from 'three/examples/jsm/lines/webgpu/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';

export interface StreamlineHandle {
  object: LineSegments2;
  material: THREE.Line2NodeMaterial;
  /** Explicit TSL uniform so dash animation updates every frame. */
  dashOffset: { value: number };
}

export function createStreamlines(positions: Float32Array): StreamlineHandle {
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(positions);
  const material = new THREE.Line2NodeMaterial({
    color: 0x0062ff,
    linewidth: 1.6,
    transparent: true,
    opacity: 0.92,
    dashed: true,
    dashSize: 0.28,
    gapSize: 0.18,
    worldUnits: false,
  });
  // Line2NodeMaterial bakes material.dashOffset === 0 into a constant when the
  // pipeline is first built. Drive the offset through an explicit node instead.
  const dashOffset = uniform(0);
  material.offsetNode = dashOffset;
  const object = new LineSegments2Class(geometry, material);
  object.computeLineDistances();
  object.frustumCulled = false;
  object.name = 'streamlines';
  object.layers.set(1);
  return { object, material, dashOffset };
}

export function disposeStreamlines(handle: StreamlineHandle | null): void {
  if (!handle) return;
  handle.object.geometry.dispose();
  handle.material.dispose();
}
