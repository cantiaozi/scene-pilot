import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DeepSeekPort } from '../src/core.js';
import type { ChatRequest } from '../src/agent/types.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function startFakeDeepSeek(
  handler: (body: Record<string, unknown>, response: import('node:http').ServerResponse) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += String(chunk);
    });
    request.on('end', () => {
      handler(JSON.parse(raw) as Record<string, unknown>, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

function requestFixture(): ChatRequest {
  return {
    system: 'system prompt',
    messages: [
      { role: 'user', content: '看压力系数' },
      {
        role: 'assistant',
        content: '先读场景',
        toolCalls: [{ id: 'call_1', name: 'scene_describe', arguments: { detail: 'full' } }],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        name: 'scene_describe',
        content: '{"ok":true}',
        image: { mimeType: 'image/png', data: 'AAAA', width: 512, height: 384 },
      },
    ],
    tools: [
      {
        name: 'field_show',
        description: 'show field',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
    ],
    temperature: 0.2,
    maxTokens: 800,
  };
}

describe('DeepSeek adapter', () => {
  it('maps OpenAI-compatible function calling into internal messages', async () => {
    let received: Record<string, unknown> | null = null;
    const baseUrl = await startFakeDeepSeek((body, response) => {
      received = body;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '我来显示压力系数。',
                tool_calls: [
                  {
                    id: 'call_2',
                    type: 'function',
                    function: {
                      name: 'field_show',
                      arguments: '{"name":"PressureCoefficient","colormap":"turbo"}',
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
    });

    const port = new DeepSeekPort({
      apiKey: 'test-key',
      baseUrl,
      model: 'deepseek-flash',
      timeoutMs: 5000,
      logger: () => undefined,
    });
    const result = await port.chat(requestFixture());

    expect(result.content).toContain('压力系数');
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]).toMatchObject({
      name: 'field_show',
      arguments: { name: 'PressureCoefficient', colormap: 'turbo' },
    });
    expect(result.usage.totalTokens).toBe(120);

    const body = received as Record<string, unknown>;
    expect(body.model).toBe('deepseek-flash');
    expect(body.stream).toBe(false);
    expect(body.thinking).toEqual({ type: 'disabled' });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: 'system', content: 'system prompt' });
    expect(messages[1]).toMatchObject({ role: 'user', content: '看压力系数' });
    const assistant = messages[2] as Record<string, unknown>;
    expect((assistant.tool_calls as Array<Record<string, unknown>>).length).toBe(1);
    const toolMessage = messages[3] as Record<string, unknown>;
    expect(toolMessage.role).toBe('tool');
    expect(toolMessage.tool_call_id).toBe('call_1');
    const toolParts = toolMessage.content as Array<Record<string, unknown>>;
    expect(toolParts[0]).toMatchObject({ type: 'text' });
    expect(String(toolParts[0].text)).toContain('截图');
    expect(toolParts[1]).toMatchObject({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' },
    });
    const tools = body.tools as Array<Record<string, unknown>>;
    expect((tools[0].function as Record<string, unknown>).name).toBe('field_show');
  });

  it('maps 401 to a PRECONDITION error with an actionable hint', async () => {
    const baseUrl = await startFakeDeepSeek((_body, response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    });
    const port = new DeepSeekPort({
      apiKey: 'bad-key',
      baseUrl,
      model: 'deepseek-flash',
      timeoutMs: 5000,
      logger: () => undefined,
    });
    await expect(port.chat(requestFixture())).rejects.toMatchObject({
      code: 'PRECONDITION',
    });
  });

  it('rejects when no API key is configured', async () => {
    const port = new DeepSeekPort({
      apiKey: null,
      baseUrl: 'http://127.0.0.1:1',
      model: 'deepseek-flash',
      timeoutMs: 1000,
    });
    await expect(port.chat(requestFixture())).rejects.toMatchObject({ code: 'PRECONDITION' });
  });
});
