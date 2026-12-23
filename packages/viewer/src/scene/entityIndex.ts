import * as THREE from 'three/webgpu';
import type { Entity } from '@scenepilot/protocol';

/** entityId <-> mesh <-> compact index mapping (index is what the ID pass writes). */
export class EntityIndex {
  private readonly entities: Entity[] = [];
  private readonly meshes: THREE.Mesh[] = [];
  private readonly meshById = new Map<string, THREE.Mesh>();
  private readonly indexById = new Map<string, number>();

  get count(): number {
    return this.entities.length;
  }

  add(entity: Entity, mesh: THREE.Mesh): void {
    const index = this.entities.length;
    this.entities.push(entity);
    this.meshes.push(mesh);
    this.meshById.set(entity.id, mesh);
    this.indexById.set(entity.id, index);
  }

  entityAt(index: number): Entity | undefined {
    return this.entities[index];
  }

  meshAt(index: number): THREE.Mesh | undefined {
    return this.meshes[index];
  }

  indexFor(id: string): number | undefined {
    return this.indexById.get(id);
  }

  meshFor(id: string): THREE.Mesh | undefined {
    return this.meshById.get(id);
  }

  allMeshes(): THREE.Mesh[] {
    return this.meshes;
  }

  entityList(): Entity[] {
    return this.entities;
  }

  /** Add renderer attributes required by the field material and ID pass. */
  ensureAttributes(fieldCount: number): void {
    this.meshes.forEach((mesh, index) => {
      const geometry = mesh.geometry;
      const position = geometry.getAttribute('position');
      if (!position) return;
      const count = position.count;

      if (!geometry.getAttribute('a_entityIndex')) {
        const data = new Float32Array(count);
        data.fill(index);
        geometry.setAttribute('a_entityIndex', new THREE.BufferAttribute(data, 1));
      }

      for (let field = 0; field < fieldCount; field += 1) {
        const name = `a_field_${field}`;
        if (!geometry.getAttribute(name)) {
          geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(count * 4), 4));
        }
      }

      if (!geometry.boundingBox) geometry.computeBoundingBox();
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    });
  }
}

export function applyEntityFaceRanges(index: EntityIndex): void {
  let triangleOffset = 0;
  index.entityList().forEach((entity, i) => {
    const geometry = index.meshAt(i)?.geometry;
    const positionCount = geometry?.getAttribute('position')?.count ?? 0;
    const triangles = geometry?.index ? Math.floor(geometry.index.count / 3) : Math.floor(positionCount / 3);
    entity.faceRange = [triangleOffset, triangleOffset + triangles];
    triangleOffset += triangles;
  });
}
