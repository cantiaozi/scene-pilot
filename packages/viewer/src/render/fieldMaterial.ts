import * as THREE from 'three';

export interface FieldUniforms {
  uLut: { value: THREE.Texture | null };
  uRange: { value: THREE.Vector2 };
  uFieldIndex: { value: number };
  uComponent: { value: number };
  uFieldVisible: { value: number };
}

export interface FieldMaterialHandle {
  material: THREE.MeshStandardMaterial;
  uniforms: FieldUniforms;
  fieldCount: number;
}

/**
 * MeshStandardMaterial + onBeforeCompile field injection.
 * Switching field / colormap / range only mutates uniforms + a 1KB LUT texture;
 * no geometry rebuild and no shader recompile. Part hover/selection is drawn by
 * a separate entity overlay (see PartHighlight).
 */
export function createFieldMaterial(fieldCount: number): FieldMaterialHandle {
  const uniforms: FieldUniforms = {
    uLut: { value: null },
    uRange: { value: new THREE.Vector2(0, 1) },
    uFieldIndex: { value: 0 },
    uComponent: { value: 0 },
    uFieldVisible: { value: 0 },
  };

  const material = new THREE.MeshStandardMaterial({
    color: 0x98a6ba,
    metalness: 0.12,
    roughness: 0.5,
    side: THREE.DoubleSide,
    envMapIntensity: 0.9,
  });
  material.name = 'scenepilot-field-material';

  if (fieldCount > 0) {
    const attributes = Array.from({ length: fieldCount }, (_, i) => `attribute vec4 a_field_${i};`).join('\n');
    const selection = Array.from(
      { length: fieldCount },
      (_, i) =>
        i === 0
          ? '  vec4 sampleValue = a_field_0;'
          : `  if (uFieldIndex > ${i - 0.5}) sampleValue = a_field_${i};`,
    ).join('\n');

    const vertexPrelude = `
${attributes}
uniform sampler2D u_lut;
uniform vec2 u_range;
uniform float uFieldIndex;
uniform float u_component;
varying vec3 vFieldColor;
`;
    const fragmentPrelude = `
varying vec3 vFieldColor;
uniform float u_fieldVisible;
`;
    const sampleCode = `
${selection}
  float fieldRaw = sampleValue.x;
  if (u_component > 0.5) fieldRaw = sampleValue.y;
  if (u_component > 1.5) fieldRaw = sampleValue.z;
  if (u_component > 2.5) fieldRaw = sampleValue.w;
  float fieldT = clamp((fieldRaw - u_range.x) / max(u_range.y - u_range.x, 1e-6), 0.0, 1.0);
  vFieldColor = texture2D(u_lut, vec2(fieldT, 0.5)).rgb;
`;

    material.onBeforeCompile = (shader) => {
      shader.uniforms.u_lut = uniforms.uLut;
      shader.uniforms.u_range = uniforms.uRange;
      shader.uniforms.u_fieldIndex = uniforms.uFieldIndex;
      shader.uniforms.u_component = uniforms.uComponent;
      shader.uniforms.u_fieldVisible = uniforms.uFieldVisible;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${vertexPrelude}`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n${sampleCode}`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${fragmentPrelude}`)
        .replace(
          '#include <dithering_fragment>',
          `#include <dithering_fragment>\n  if (u_fieldVisible > 0.5) gl_FragColor.rgb = vFieldColor;`,
        );
    };
    material.customProgramCacheKey = () => `scenepilot-field-${fieldCount}`;
  }

  return { material, uniforms, fieldCount };
}

export function disposeFieldMaterial(handle: FieldMaterialHandle | null): void {
  handle?.material.dispose();
}
