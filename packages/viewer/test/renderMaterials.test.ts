import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { createFieldMaterial, disposeFieldMaterial } from '../src/render/fieldMaterial.js';
import { createStreamlines, disposeStreamlines } from '../src/render/streamlines.js';

describe('WebGPU render materials', () => {
  it('builds TSL surface and field materials with live uniforms', () => {
    const lut = new THREE.DataTexture(new Uint8Array(256 * 4), 256, 1, THREE.RGBAFormat);
    lut.colorSpace = THREE.SRGBColorSpace;
    lut.needsUpdate = true;
    const handle = createFieldMaterial(3, lut);

    expect(handle.baseMaterial.isMeshStandardNodeMaterial).toBe(true);
    expect(handle.fieldMaterial.isMeshBasicNodeMaterial).toBe(true);
    expect(handle.fieldMaterial.colorNode).not.toBeNull();
    expect(handle.fieldCount).toBe(3);

    handle.uniforms.uRange.value.set(-1, 1);
    handle.uniforms.uFieldIndex.value = 2;
    handle.uniforms.uComponent.value = 1;
    expect(handle.uniforms.uRange.value.toArray()).toEqual([-1, 1]);
    expect(handle.uniforms.uFieldIndex.value).toBe(2);
    expect(handle.uniforms.uComponent.value).toBe(1);

    disposeFieldMaterial(handle);
    lut.dispose();
  });

  it('uses an explicit TSL dash offset uniform for streamlines', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0]);
    const handle = createStreamlines(positions);

    expect(handle.material.isLine2NodeMaterial).toBe(true);
    expect(handle.material.offsetNode).toBe(handle.dashOffset);
    handle.dashOffset.value = -0.5;
    expect(handle.dashOffset.value).toBe(-0.5);

    disposeStreamlines(handle);
  });
});
