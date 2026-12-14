import { describe, expect, it } from 'vitest';
import {
  backgroundGradientStops,
  GRADIENT_BOTTOM,
  GRADIENT_TOP,
} from '../src/render/background.js';

function channels(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

describe('backgroundGradientStops', () => {
  it('keeps the configured backdrop as the lower stop', () => {
    const stops = backgroundGradientStops('#f3f5f5');
    expect(stops.bottom).toBe('#f3f5f5');
    expect(stops.top).not.toBe(stops.bottom);
  });

  it('darkens the upper stop and keeps neutral backdrops cool', () => {
    const stops = backgroundGradientStops('#ffffff');
    const [topR, topG, topB] = channels(stops.top);
    expect(topR + topG + topB).toBeLessThan(255 * 3);
    expect(topB).toBeGreaterThanOrEqual(topR);
    expect(topG).toBeGreaterThanOrEqual(topR);
  });

  it('supports short hex colors', () => {
    expect(backgroundGradientStops('#fff').bottom).toBe('#ffffff');
  });

  it('falls back to the reference stops for invalid colors', () => {
    expect(backgroundGradientStops('not-a-color')).toEqual({
      top: GRADIENT_TOP,
      bottom: GRADIENT_BOTTOM,
    });
  });
});
