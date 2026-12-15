import { describe, expect, it } from 'vitest';
import { mapFramePoint } from '../src/app/cuaGeometry.js';

describe('computer-use coordinate mapping', () => {
  it('maps screenshot pixels to CSS viewport pixels using both axes', () => {
    const mapped = mapFramePoint(
      { width: 2000, height: 1200 },
      { width: 1000, height: 600, dpr: 2 },
      1000,
      600,
    );
    expect(mapped).toEqual({ x: 500, y: 300 });
  });

  it('rejects coordinates outside the latest screenshot', () => {
    const frame = { width: 1280, height: 800 };
    const viewport = { width: 1280, height: 800, dpr: 1 };
    expect(() => mapFramePoint(frame, viewport, -1, 0)).toThrow(/超出/);
    expect(() => mapFramePoint(frame, viewport, 1281, 0)).toThrow(/超出/);
    expect(() => mapFramePoint(frame, viewport, 0, 801)).toThrow(/超出/);
  });
});
