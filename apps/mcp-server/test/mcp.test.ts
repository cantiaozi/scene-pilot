import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TOOL_NAME_PATTERN } from '@scenepilot/protocol';
import { createMcpServer, ToolRuntime } from '../src/core.js';
import { SimulatedBridge } from '../../../packages/eval/src/simulatedBridge.js';

function tempDir(name: string): string {
  const dir = join(process.cwd(), '.tmp', `${name}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close().catch(() => undefined);
  }
});

describe('MCP server (in-memory transport)', () => {
  it('lists the 12 tools and executes a call through the MCP protocol', async () => {
    const bridge = new SimulatedBridge();
    const runtime = new ToolRuntime({
      bridge,
      reportsDir: tempDir('mcp-reports'),
      logger: () => undefined,
    });
    const server = createMcpServer(runtime);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'scenepilot-test', version: '0.1.0' });
    await client.connect(clientTransport);
    closers.push(async () => {
      await client.close();
      await server.close();
    });

    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(12);
    for (const tool of listed.tools) {
      expect(TOOL_NAME_PATTERN.test(tool.name)).toBe(true);
      expect(tool.inputSchema.type).toBe('object');
    }
    expect(listed.tools.map((tool) => tool.name)).toContain('scene_describe');
    expect(listed.tools.map((tool) => tool.name)).toContain('report_compose');

    const describe = await client.callTool({ name: 'scene_describe', arguments: { detail: 'full' } });
    expect(describe.isError).toBeFalsy();
    const text = (describe.content as Array<{ type: string; text?: string }>).find(
      (block) => block.type === 'text',
    );
    expect(text?.text).toContain('PressureCoefficient');

    const invalid = await client.callTool({
      name: 'scene_set_visibility',
      arguments: { ids: ['does-not-exist'], visible: false },
    });
    expect(invalid.isError).toBe(true);
    const errorText = (invalid.content as Array<{ type: string; text?: string }>).find(
      (block) => block.type === 'text',
    );
    expect(errorText?.text).toContain('NOT_FOUND');
  });
});
