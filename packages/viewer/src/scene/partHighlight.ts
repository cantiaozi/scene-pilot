import * as THREE from 'three';

/**
 * Part/entity-level highlight overlay. It reuses the source geometry and draws
 * a translucent tint on top of the whole part (e.g. leftWing), without touching
 * the source material or any other entity. This is intentionally object-level,
 * not triangle-level.
 */
export class PartHighlight {
  readonly mesh: THREE.Mesh;
  private readonly material: THREE.MeshBasicMaterial;
  private readonly placeholder = new THREE.BufferGeometry();
  private clippingApplied: boolean | null = null;

  constructor(color: number, opacity: number) {
    this.material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      side: THREE.DoubleSide,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      toneMapped: false,
    });
    this.mesh = new THREE.Mesh(this.placeholder, this.material);
    this.mesh.matrixAutoUpdate = false;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 850;
    this.mesh.layers.set(1);
  }

  setSource(source: THREE.Mesh | null): void {
    if (!source) {
      this.mesh.visible = false;
      return;
    }
    if (this.mesh.geometry !== source.geometry) {
      this.mesh.geometry = source.geometry;
    }
    this.mesh.matrix.copy(source.matrixWorld);
    this.mesh.matrixWorld.copy(source.matrixWorld);
    this.mesh.matrixWorldNeedsUpdate = true;
    this.mesh.visible = source.visible;
  }

  setVisible(visible: boolean): void {
    this.mesh.visible = visible;
  }

  setClipping(planes: THREE.Plane[] | null): void {
    if (this.clippingApplied === (planes !== null)) {
      this.material.clippingPlanes = planes;
      return;
    }
    this.material.clippingPlanes = planes;
    this.material.needsUpdate = true;
    this.clippingApplied = planes !== null;
  }

  dispose(): void {
    this.placeholder.dispose();
    this.material.dispose();
  }
}
