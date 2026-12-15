import { describe, expect, it } from 'vitest';
import {
  COMPUTER_USE_TOOL,
  COMPUTER_USE_TOOL_NAME,
  ComputerUse,
  pngSize,
} from '../src/core.js';

function fakePng(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buffer, 0);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

describe('browser computer-use', () => {
  it('declares the generic browser primitives and coordinate contract', () => {
    expect(COMPUTER_USE_TOOL.name).toBe(COMPUTER_USE_TOOL_NAME);
    const schema = COMPUTER_USE_TOOL.parameters.properties;
    const action = schema.action as { enum?: string[] };
    expect(action.enum).toContain('screenshot');
    expect(action.enum).toContain('click');
    expect(action.enum).toContain('type');
    expect(action.enum).toContain('drag');
    expect(COMPUTER_USE_TOOL.parameters.required).toEqual(['action']);
  });

  it('reads dimensions from a PNG header', () => {
    expect(pngSize(fakePng(1280, 800))).toEqual({ width: 1280, height: 800 });
    expect(() => pngSize(Buffer.from('not-a-png'))).toThrowError(/PNG/);
  });

  it('rejects unknown actions before trying to connect to a browser', async () => {
    const computerUse = new ComputerUse({ cdpUrl: 'http://127.0.0.1:1', logger: () => undefined });
    const result = await computerUse.execute({ action: 'eval', script: '1 + 1' }, 'session-1');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARG');
  });
});
