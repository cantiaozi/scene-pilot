import * as THREE from 'three/webgpu';
import {
  SYNTHETIC_FIELDS,
  syntheticFieldAttribute,
  type Vec3,
} from '@scenepilot/protocol';

/**
 * Attach the analytic synthetic fields to geometry loaded from the bundled
 * aircraft GLB. Field values depend only on position and entity id, so they
 * stay valid whatever vertex order the glTF loader produces.
 */
export function attachSyntheticFields(geometry: THREE.BufferGeometry, entityId: string): void {
  const position = geometry.getAttribute('position');
  const count = position.count;
  const data = SYNTHETIC_FIELDS.map(() => new Float32Array(count * 4));
  for (let i = 0; i < count; i += 1) {
    const point: Vec3 = [position.getX(i), position.getY(i), position.getZ(i)];
    SYNTHETIC_FIELDS.forEach((field, fieldIndex) => {
      const [v0, v1, v2, v3] = syntheticFieldAttribute(entityId, field.name, point);
      const target = data[fieldIndex];
      target[i * 4] = v0;
      target[i * 4 + 1] = v1;
      target[i * 4 + 2] = v2;
      target[i * 4 + 3] = v3;
    });
  }
  for (let fieldIndex = 0; fieldIndex < SYNTHETIC_FIELDS.length; fieldIndex += 1) {
    geometry.setAttribute(`a_field_${fieldIndex}`, new THREE.BufferAttribute(data[fieldIndex], 4));
  }
}
