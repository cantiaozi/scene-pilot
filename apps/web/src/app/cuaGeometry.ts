import { ToolFailure } from '@scenepilot/protocol';

export interface FrameSize {
  width: number;
  height: number;
}

export interface ViewportSize extends FrameSize {
  dpr: number;
}

/** Convert screenshot pixel coordinates (top-left origin) to CSS viewport pixels. */
export function mapFramePoint(
  frame: FrameSize,
  viewport: ViewportSize,
  x: number,
  y: number,
): { x: number; y: number } {
  if (x < 0 || y < 0 || x > frame.width || y > frame.height) {
    throw new ToolFailure(
      'INVALID_ARG',
      `坐标 (${x}, ${y}) 超出最近一张截图范围 ${frame.width}×${frame.height}`,
      '请使用最新截图中的像素坐标，左上角为 (0,0)。',
    );
  }
  return {
    x: (x / frame.width) * viewport.width,
    y: (y / frame.height) * viewport.height,
  };
}
