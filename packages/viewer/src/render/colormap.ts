import * as THREE from 'three/webgpu';
import type { ColormapName } from '@scenepilot/protocol';

type Rgb = [number, number, number];

const CONTROL_POINTS: Record<ColormapName, string[]> = {
  turbo: [
    '#30123b',
    '#4145ab',
    '#4675ed',
    '#39a2fc',
    '#1bcfd4',
    '#24eca6',
    '#61fc6c',
    '#a4fc3b',
    '#d1e834',
    '#f3c63a',
    '#fe9b2d',
    '#f36315',
    '#d93806',
    '#b11901',
    '#7a0402',
  ],
  viridis: [
    '#440154',
    '#482878',
    '#3e4989',
    '#31688e',
    '#26828e',
    '#1f9e89',
    '#35b779',
    '#6ece58',
    '#b5de2b',
    '#fde725',
  ],
  coolwarm: [
    '#3b4cc0',
    '#6788ee',
    '#9abbff',
    '#c9d7f0',
    '#dddddd',
    '#f2cbb7',
    '#f7a889',
    '#e26952',
    '#b40426',
  ],
  grayscale: ['#101010', '#f5f5f5'],
};

const LUT_SIZE = 256;

function hexToRgb(hex: string): Rgb {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function sampleControlPoints(name: ColormapName, t: number): Rgb {
  const points = CONTROL_POINTS[name].map(hexToRgb);
  if (points.length === 1) return points[0];
  const scaled = t * (points.length - 1);
  const index = Math.min(points.length - 2, Math.max(0, Math.floor(scaled)));
  const local = scaled - index;
  const a = points[index];
  const b = points[index + 1];
  return [a[0] + (b[0] - a[0]) * local, a[1] + (b[1] - a[1]) * local, a[2] + (b[2] - a[2]) * local];
}

function buildLutData(name: ColormapName): Uint8Array {
  const data = new Uint8Array(LUT_SIZE * 4);
  for (let i = 0; i < LUT_SIZE; i += 1) {
    const [r, g, b] = sampleControlPoints(name, i / (LUT_SIZE - 1));
    data[i * 4] = Math.round(r);
    data[i * 4 + 1] = Math.round(g);
    data[i * 4 + 2] = Math.round(b);
    data[i * 4 + 3] = 255;
  }
  return data;
}

export function createColormapTexture(name: ColormapName = 'turbo'): THREE.DataTexture {
  const texture = new THREE.DataTexture(buildLutData(name), LUT_SIZE, 1, THREE.RGBAFormat);
  // LUT entries are authored in sRGB. The TSL field material samples this
  // texture in linear working space and the renderer converts the result back
  // to sRGB on output, so the displayed swatches match the palette above.
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

export function updateColormapTexture(texture: THREE.DataTexture, name: ColormapName): void {
  const data = buildLutData(name);
  texture.image.data = data;
  texture.needsUpdate = true;
}

export function colormapCss(name: ColormapName): string {
  return `linear-gradient(90deg, ${CONTROL_POINTS[name].join(', ')})`;
}
