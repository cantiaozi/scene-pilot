import type { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 as LineSegments2Class } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';

export interface StreamlineHandle {
  object: LineSegments2;
  material: LineMaterial;
}

export function createStreamlines(positions: Float32Array): StreamlineHandle {
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(positions);
  const material = new LineMaterial({
    color: 0x0062ff,
    linewidth: 1.6,
    transparent: true,
    opacity: 0.92,
    dashed: true,
    dashSize: 0.28,
    gapSize: 0.18,
    dashScale: 1,
    worldUnits: false,
  });
  const object = new LineSegments2Class(geometry, material);
  object.computeLineDistances();
  object.frustumCulled = false;
  object.name = 'streamlines';
  object.layers.set(1);
  return { object, material };
}

export function setStreamlineResolution(material: LineMaterial, width: number, height: number): void {
  material.resolution.set(Math.max(1, width), Math.max(1, height));
}

export function disposeStreamlines(handle: StreamlineHandle | null): void {
  if (!handle) return;
  handle.object.geometry.dispose();
  handle.material.dispose();
}
