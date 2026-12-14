import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  APP_NAME,
  APP_VERSION,
  toMcpToolDefinitions,
  toolResultToText,
  type ToolResult,
} from '@scenepilot/protocol';
import type { ToolRuntime } from '../tools/pipeline.js';

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

function resultToContent(result: ToolResult): ContentBlock[] {
  const content: ContentBlock[] = [{ type: 'text', text: toolResultToText(result) }];
  if (result.image) {
    content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType });
  }
  return content;
}

export function createMcpServer(runtime: ToolRuntime): Server {
  const server = new Server(
    { name: APP_NAME, version: APP_VERSION },
    {
      capabilities: { tools: {} },
      instructions: 'ScenePilot exposes a 12-tool 3D post-processing contract. Always call scene_describe before writing.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toMcpToolDefinitions() as never,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await runtime.execute(request.params.name, request.params.arguments ?? {});
    return {
      content: resultToContent(result) as never,
      ...(result.ok ? {} : { isError: true }),
    };
  });

  return server;
}

export async function startMcpStdio(runtime: ToolRuntime): Promise<Server> {
  const server = createMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
