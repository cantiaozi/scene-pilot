import { describe, expect, it } from 'vitest';
import { createSyntheticState, toDigest } from '@scenepilot/protocol';
import {
  COMPUTER_USE_TOOL,
  COMPUTER_USE_TOOL_NAME,
  ComputerUse,
  type BridgePort,
  type BridgeRequestOptions,
} from '../src/core.js';

interface RecordedCall {
  op: string;
  args: Record<string, unknown>;
  options?: BridgeRequestOptions;
}

function fakeBridge(response: unknown): { bridge: BridgePort; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const bridge: BridgePort = {
    isConnected: () => true,
    async request<T>(op: string, args: unknown, options?: BridgeRequestOptions): Promise<T> {
      calls.push({ op, args: args as Record<string, unknown>, options });
      if (response instanceof Error) throw response;
      return response as T;
    },
  };
  return { bridge, calls };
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

  it('rejects unknown actions before calling the bridge', async () => {
    const { bridge, calls } = fakeBridge({});
    const computerUse = new ComputerUse({ bridge, logger: () => undefined });
    const result = await computerUse.execute({ action: 'eval', script: '1 + 1' }, 'session-1');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARG');
    expect(calls).toHaveLength(0);
  });

  it('validates coordinate arguments before calling the bridge', async () => {
    const { bridge, calls } = fakeBridge({});
    const computerUse = new ComputerUse({ bridge, logger: () => undefined });
    const result = await computerUse.execute({ action: 'click' }, 'session-1');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INVALID_ARG');
    expect(calls).toHaveLength(0);
  });

  it('routes actions to the page through the bridge and wraps the screenshot result', async () => {
    const state = createSyntheticState();
    const digest = toDigest(state);
    const image = { mimeType: 'image/png' as const, data: 'AAAA', width: 800, height: 600 };
    const { bridge, calls } = fakeBridge({
      data: { action: 'screenshot', screenshot: { width: 800, height: 600 } },
      digest,
      revision: state.revision,
      image,
    });
    const computerUse = new ComputerUse({ bridge, showCursor: false, logger: () => undefined });

    const result = await computerUse.execute({ action: 'screenshot' }, 'session-xyz');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      op: '__cua',
      args: { action: 'screenshot', showCursor: false },
      options: { sessionId: 'session-xyz' },
    });
    expect(result.ok).toBe(true);
    expect(result.digest).toEqual(digest);
    expect(result.image).toEqual(image);
    expect(result.data).toMatchObject({ action: 'screenshot' });
  });

  it('normalizes key/scroll arguments and surfaces bridge failures as tool errors', async () => {
    const failure = new Error('bridge offline');
    const { bridge, calls } = fakeBridge(failure);
    const computerUse = new ComputerUse({ bridge, logger: () => undefined });

    await computerUse.execute({ action: 'key', key: 'Space' }, 'session-1');
    await computerUse.execute({ action: 'scroll', deltaY: 300, repeat: 50 }, 'session-1');

    expect(calls[0]?.args).toMatchObject({ action: 'key', key: ' ' });
    expect(calls[1]?.args).toMatchObject({ action: 'scroll', repeat: 20 });

    const result = await computerUse.execute({ action: 'wait', ms: 10 }, 'session-1');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('INTERNAL');
  });
});
