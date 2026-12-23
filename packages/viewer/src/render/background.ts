import * as THREE from 'three/webgpu';

/**
 * Reference workbench viewer gradient: a vertical light backdrop.
 * top `#b3cccc`, bottom `#f3f5f5`. The top stop keeps the bottom hue while
 * trading 21 points of lightness for 7 points of saturation, so any solid
 * backdrop color can be expanded into the same sky-like gradient.
 */
export const GRADIENT_TOP = '#b3cccc';
export const GRADIENT_BOTTOM = '#f3f5f5';

type Rgb = [number, number, number];

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function hexToRgb(hex: string): Rgb | null {
  const value = hex.trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) {
    return [
      Number.parseInt(`${short[1]}${short[1]}`, 16),
      Number.parseInt(`${short[2]}${short[2]}`, 16),
      Number.parseInt(`${short[3]}${short[3]}`, 16),
    ];
  }
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (!long) return null;
  return [Number.parseInt(long[1], 16), Number.parseInt(long[2], 16), Number.parseInt(long[3], 16)];
}

function rgbToHex(rgb: Rgb): string {
  return `#${rgb
    .map((channel) => Math.round(clamp01(channel / 255) * 255).toString(16).padStart(2, '0'))
    .join('')}`;
}

function rgbToHsl([r, g, b]: Rgb): Hsl {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: lightness };
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue: number;
  if (max === red) hue = (green - blue) / delta + (green < blue ? 6 : 0);
  else if (max === green) hue = (blue - red) / delta + 2;
  else hue = (red - green) / delta + 4;
  return { h: hue * 60, s: saturation, l: lightness };
}

function hueToChannel(p: number, q: number, t: number): number {
  let channel = t;
  if (channel < 0) channel += 1;
  if (channel > 1) channel -= 1;
  if (channel < 1 / 6) return p + (q - p) * 6 * channel;
  if (channel < 1 / 2) return q;
  if (channel < 2 / 3) return p + (q - p) * (2 / 3 - channel) * 6;
  return p;
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  if (s === 0) {
    const value = Math.round(l * 255);
    return [value, value, value];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (((h % 360) + 360) % 360) / 360;
  return [
    Math.round(hueToChannel(p, q, hue + 1 / 3) * 255),
    Math.round(hueToChannel(p, q, hue) * 255),
    Math.round(hueToChannel(p, q, hue - 1 / 3) * 255),
  ];
}

/** Two gradient stops for a solid background color (top first). */
export function backgroundGradientStops(color: string): { top: string; bottom: string } {
  const rgb = hexToRgb(color);
  if (!rgb) return { top: GRADIENT_TOP, bottom: GRADIENT_BOTTOM };
  const hsl = rgbToHsl(rgb);
  const top = hslToRgb({
    // Neutral backdrops have an undefined hue; nudge them to the cool blue-grey
    // of the reference gradient instead of letting HSL pick red.
    h: hsl.s < 0.03 ? 180 : hsl.h,
    s: clamp01(hsl.s + 0.07),
    l: clamp01(hsl.l - 0.21),
  });
  return { top: rgbToHex(top), bottom: rgbToHex(rgb) };
}

/**
 * Canvas texture used as `scene.background`. It fills the viewport and keeps
 * the gradient display-referred (`SRGBColorSpace` disables tone mapping for
 * backgrounds in three.js), so #f3f5f5 renders exactly as authored.
 */
export function createBackgroundTexture(color: string): THREE.CanvasTexture {
  const { top, bottom } = backgroundGradientStops(color);
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 512;
  const context = canvas.getContext('2d');
  if (context) {
    const gradient = context.createLinearGradient(0, 0, 0, canvas.height);
    gradient.addColorStop(0, top);
    gradient.addColorStop(1, bottom);
    context.fillStyle = gradient;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.name = 'scenepilot-background';
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}
