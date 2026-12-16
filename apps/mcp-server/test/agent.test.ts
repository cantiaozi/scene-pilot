import { describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  ToolRuntime,
  AgentRunner,
  findLatestTraceFile,
  readTraceToolCalls,
  COMPUTER_USE_TOOL,
} from '../src/core.js';
import { okResult, toDigest } from '@scenepilot/protocol';
import type { BridgePort } from '../src/bridge/port.js';
import type { ChatPort, ChatRequest, ChatResponse } from '../src/agent/types.js';
import { SimulatedBridge } from '../../../packages/eval/src/simulatedBridge.js';

function tempDir(name: string): string {
  const dir = join(
    process.cwd(),
    '.tmp',
    `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function usage(text = ''): ChatResponse['usage'] {
  return { promptTokens: 0, completionTokens: text.length, totalTokens: text.length };
}

function scriptedPort(
  steps: Array<{ name: string; arguments: Record<string, unknown> }>,
  final = '已完成。',
): ChatPort {
  let index = 0;
  return {
    id: 'scripted-test-port',
    async chat() {
      if (index < steps.length) {
        const step = steps[index];
        index += 1;
        return {
          content: '',
          toolCalls: [{ id: `call_${index}`, name: step.name, arguments: step.arguments }],
          usage: usage('tool'),
        };
      }
      return { content: final, toolCalls: [], usage: usage(final) };
    },
  };
}

describe('agent loop (scripted port + simulated browser)', () => {
  it('executes a scripted task end to end and records a trace', async () => {
    const tracesDir = tempDir('traces');
    const reportsDir = tempDir('reports');
    const bridge = new SimulatedBridge();
    const runtime = new ToolRuntime({ bridge, reportsDir, logger: () => undefined });
    const port = scriptedPort(
      [
        { name: 'scene_describe', arguments: {} },
        {
          name: 'scene_set_visibility',
          arguments: { ids: ['e_wing_left', 'e_wing_right', 'e_tail'], visible: false },
        },
      ],
      '只看机身完成。',
    );
    const agent = new AgentRunner({
      runtime,
      tracesDir,
      ports: { llm: () => port },
      logger: () => undefined,
    });

    const reply = await agent.run({ text: '只看机身。' });
    expect(reply.status).toBe('done');
    expect(reply.steps).toBe(2);
    expect(reply.summary).toBe('只看机身完成。');
    expect(reply.traceFile).toBeTruthy();
    const state = bridge.getState();
    expect(state.entities.e_fuselage.visible).toBe(true);
    expect(state.entities.e_wing_left.visible).toBe(false);
    expect(state.entities.e_wing_right.visible).toBe(false);
    expect(state.entities.e_tail.visible).toBe(false);

    const file = findLatestTraceFile(tracesDir);
    expect(file).toBeTruthy();
    const calls = readTraceToolCalls(file!);
    expect(calls.map((call) => call.name)).toEqual(['scene_describe', 'scene_set_visibility']);
  });

  it('executes an internal computer_use tool and passes its screenshot to the LLM', async () => {
    const bridge = new SimulatedBridge();
    const runtime = new ToolRuntime({
      bridge,
      reportsDir: tempDir('cua-reports'),
      logger: () => undefined,
    });
    const requests: ChatRequest[] = [];
    const fakePort: ChatPort = {
      id: 'fake-llm',
      async chat(request: ChatRequest): Promise<ChatResponse> {
        requests.push(request);
        if (requests.length === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'call_cua', name: 'computer_use', arguments: { action: 'screenshot' } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        return {
          content: '看到界面。',
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    };
    let seenSession: string | undefined;
    let seenArgs: unknown;
    const agent = new AgentRunner({
      runtime,
      tracesDir: tempDir('cua-traces'),
      ports: { llm: () => fakePort },
      internalTools: [
        {
          spec: COMPUTER_USE_TOOL,
          async execute(args, context) {
            seenArgs = args;
            seenSession = context.sessionId;
            const state = bridge.getState();
            return okResult(
              { action: 'screenshot', screenshot: { width: 1, height: 1 } },
              toDigest(state),
              { revision: state.revision, durationMs: 3 },
              { mimeType: 'image/png', data: 'AAAA', width: 1, height: 1 },
            );
          },
        },
      ],
      logger: () => undefined,
    });

    const reply = await agent.run({
      text: '看看现在界面',
      sessionId: 'session-test',
    });

    expect(reply.status).toBe('done');
    expect(reply.steps).toBe(1);
    expect(reply.summary).toBe('看到界面。');
    expect(seenArgs).toEqual({ action: 'screenshot' });
    expect(seenSession).toBe('session-test');
    expect(requests[0]?.tools.some((tool) => tool.name === 'computer_use')).toBe(true);
    const toolMessage = requests[1]?.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.role).toBe('tool');
    if (toolMessage?.role === 'tool') {
      expect(toolMessage.image).toMatchObject({ mimeType: 'image/png', data: 'AAAA' });
    }
  });

  it('aborts after three identical tool calls', async () => {
    const tracesDir = tempDir('loop-traces');
    const bridge = new SimulatedBridge();
    const runtime = new ToolRuntime({
      bridge,
      reportsDir: tempDir('loop-reports'),
      logger: () => undefined,
    });
    let counter = 0;
    const loopingPort: ChatPort = {
      id: 'loop',
      async chat() {
        counter += 1;
        return {
          content: 'again',
          toolCalls: [
            {
              id: `call_${counter}`,
              name: 'scene_describe',
              arguments: {},
            },
          ],
          usage: usage('again'),
        };
      },
    };
    const agent = new AgentRunner({
      runtime,
      tracesDir,
      ports: { llm: () => loopingPort },
      logger: () => undefined,
    });
    const reply = await agent.run({ text: 'loop' });
    expect(reply.status).toBe('aborted');
    expect(reply.error?.code).toBe('LOOP_DETECTED');
    expect(reply.steps).toBe(3);
  });

  it('forwards prior conversation turns before the current instruction', async () => {
    const tracesDir = tempDir('history-traces');
    const runtime = new ToolRuntime({
      bridge: new SimulatedBridge(),
      reportsDir: tempDir('history-reports'),
      logger: () => undefined,
    });
    let captured: ChatRequest['messages'] = [];
    const recordingPort: ChatPort = {
      id: 'recording',
      async chat(request) {
        captured = request.messages;
        return { content: '已收到。', toolCalls: [], usage: usage('ok') };
      },
    };
    const agent = new AgentRunner({
      runtime,
      tracesDir,
      ports: { llm: () => recordingPort },
      logger: () => undefined,
    });

    const reply = await agent.run({
      text: '再执行一次上一条命令。',
      history: [
        { role: 'user', content: '只看机身。' },
        { role: 'assistant', content: '已隐藏 WingLeft、WingRight、Tail。' },
      ],
    });

    expect(reply.status).toBe('done');
    expect(captured.map((message) => `${message.role}:${message.content}`)).toEqual([
      'user:只看机身。',
      'assistant:已隐藏 WingLeft、WingRight、Tail。',
      'user:再执行一次上一条命令。',
    ]);
  });

  it('fails with a precondition error when no chat port is configured', async () => {
    const tracesDir = tempDir('no-port-traces');
    const bridge = new SimulatedBridge();
    const runtime = new ToolRuntime({
      bridge,
      reportsDir: tempDir('no-port-reports'),
      logger: () => undefined,
    });
    const agent = new AgentRunner({
      runtime,
      tracesDir,
      ports: {},
      logger: () => undefined,
    });

    const reply = await agent.run({ text: '看看场景。' });
    expect(reply.status).toBe('error');
    expect(reply.error?.code).toBe('PRECONDITION');
  });

  it('fails fast when the browser is disconnected', async () => {
    const offline: BridgePort = {
      isConnected: () => false,
      request: async () => {
        throw new Error('must not be called');
      },
    };
    const runtime = new ToolRuntime({
      bridge: offline,
      reportsDir: tempDir('offline-reports'),
      logger: () => undefined,
    });
    const started = Date.now();
    const result = await runtime.execute('scene_describe', {});
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('BRIDGE_UNAVAILABLE');
  });
});
