import * as THREE from 'three/webgpu';
import {
  attribute,
  clamp,
  equal,
  float,
  max,
  select,
  texture,
  toneMapping,
  toneMappingExposure,
  uniform,
  vec2,
  vec4,
} from 'three/tsl';

export interface FieldUniforms {
  uRange: { value: THREE.Vector2 };
  uFieldIndex: { value: number };
  uComponent: { value: number };
}

export interface FieldMaterialHandle {
  /** Regular PBR surface shading, used when no field overlay is visible. */
  baseMaterial: THREE.MeshStandardNodeMaterial;
  /** Unlit LUT material, compiled to WGSL on WebGPU and GLSL on the WebGL2 fallback. */
  fieldMaterial: THREE.MeshBasicNodeMaterial;
  uniforms: FieldUniforms;
  fieldCount: number;
}

/**
 * WebGPURenderer applies renderer.toneMapping in its shared output pass, which
 * would also tone-map the gradient background, unlit overlays and the LUT
 * field colors. To keep the previous display-referred look we leave renderer
 * tone mapping off and apply ACES only to the lit surface material here.
 */
class SurfaceNodeMaterial extends THREE.MeshStandardNodeMaterial {
  override setupOutput(
    builder: Parameters<THREE.MeshStandardNodeMaterial['setupOutput']>[0],
    outputNode: Parameters<THREE.MeshStandardNodeMaterial['setupOutput']>[1],
  ): ReturnType<THREE.MeshStandardNodeMaterial['setupOutput']> {
    const color = outputNode as unknown as ReturnType<typeof vec4>;
    // ToneMappingNode already wraps its result in a vec4 (rgb + alpha).
    const mapped = toneMapping(
      THREE.ACESFilmicToneMapping,
      toneMappingExposure,
      color.rgb,
    ) as unknown as ReturnType<typeof vec4>;
    return super.setupOutput(builder, mapped);
  }
}

/**
 * TSL field material. It runs on both WebGPURenderer backends (WebGPU and the
 * WebGL2 fallback): field / component / range are uniforms and the colormap is
 * a 1KB LUT texture, so changing them never rebuilds geometry or shaders.
 *
 * Field colors go through the unlit fieldMaterial (tone mapping disabled) so
 * they stay display-referred like the original WebGL output; the surface
 * material keeps the regular ACES-lit PBR look when no field is shown.
 */
export function createFieldMaterial(fieldCount: number, lut: THREE.Texture): FieldMaterialHandle {
  const uRange = uniform(new THREE.Vector2(0, 1));
  const uFieldIndex = uniform(0);
  const uComponent = uniform(0);

  const baseMaterial = new SurfaceNodeMaterial({
    color: 0x98a6ba,
    metalness: 0.12,
    roughness: 0.5,
    side: THREE.DoubleSide,
  });
  baseMaterial.name = 'scenepilot-surface-material';

  const fieldMaterial = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  fieldMaterial.name = 'scenepilot-field-material';

  if (fieldCount > 0) {
    const samples = Array.from({ length: fieldCount }, (_, i) => attribute(`a_field_${i}`, 'vec4'));
    // Start with a select node so the inferred type stays Node<'vec4'>.
    let sample = select(uFieldIndex.greaterThan(-1), samples[0], samples[0]);
    for (let i = 1; i < fieldCount; i += 1) {
      sample = select(uFieldIndex.greaterThan(i - 0.5), samples[i], sample);
    }

    let raw = sample.x;
    raw = select(equal(uComponent, 1), sample.y, raw);
    raw = select(equal(uComponent, 2), sample.z, raw);
    raw = select(equal(uComponent, 3), sample.w, raw);

    const span = max(uRange.y.sub(uRange.x), float(1e-6));
    const t = clamp(raw.sub(uRange.x).div(span), 0.0, 1.0);
    // The LUT texture uses SRGBColorSpace, so TSL decodes the sRGB swatches to
    // linear working space; the output pass converts them back on display.
    fieldMaterial.colorNode = texture(lut, vec2(t, 0.5)).rgb;
  }

  return {
    baseMaterial,
    fieldMaterial,
    uniforms: { uRange, uFieldIndex, uComponent },
    fieldCount,
  };
}

export function disposeFieldMaterial(handle: FieldMaterialHandle | null): void {
  handle?.baseMaterial.dispose();
  handle?.fieldMaterial.dispose();
}
