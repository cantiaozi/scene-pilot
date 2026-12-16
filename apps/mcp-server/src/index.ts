import { DeepSeekPort } from './agent/deepseek.js';
import { AgentRunner, type InternalAgentTool } from './agent/loop.js';
import { BridgeServer } from './bridge/server.js';
import { bridgeUrlHint, loadConfig } from './config.js';
import { ToolRuntime } from './tools/pipeline.js';
import { COMPUTER_USE_TOOL, ComputerUse } from './agent/computerUse.js';
import { startMcpStdio } from './mcp/server.js';
import type { ChatReply } from '@scenepilot/protocol';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface ParsedArgs {
  dev: boolean;
  forceStdio: boolean;
  noStdio: boolean;
  port?: number;
  token?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = new Set(argv);
  const portArg = argv.find((arg) => arg.startsWith('--port='));
  const tokenArg = argv.find((arg) => arg.startsWith('--token='));
  const result: ParsedArgs = {
    dev: args.has('--dev'),
    forceStdio: args.has('--stdio'),
    noStdio: args.has('--no-stdio'),
  };
  if (portArg) {
    const port = Number.parseInt(portArg.slice('--port='.length), 10);
    if (Number.isFinite(port)) result.port = port;
  }
  if (tokenArg) result.token = tokenArg.slice('--token='.length);
  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig({ dev: args.dev, port: args.port, token: args.token });
  const llmAvailable = Boolean(config.deepseek.apiKey);

  const bridge = new BridgeServer({
    host: config.bridgeHost,
    port: config.bridgePort,
    maxSessions: config.maxSessions,
    token: config.token,
    webUrl: config.webUrl,
    hints: () =>
      llmAvailable
        ? []
        : ['未配置 DEEPSEEK_API_KEY：请在项目根目录 .env 中设置后重启 pnpm dev。'],
  });

  const runtime = new ToolRuntime({
    bridge,
    reportsDir: config.reportsDir,
    webUrl: config.webUrl,
    logger: (message) => console.error(`[tools] ${message}`),
  });

  const internalTools: InternalAgentTool[] = [];
  if (config.computerUse.enabled) {
    const computerUse = new ComputerUse({
      bridge,
      showCursor: config.computerUse.showCursor,
      logger: (message) => console.error(`[computer-use] ${message}`),
    });
    internalTools.push({
      spec: COMPUTER_USE_TOOL,
      execute: (args, context) => computerUse.execute(args, context.sessionId),
    });
  }

  const agent = new AgentRunner({
    runtime,
    tracesDir: config.tracesDir,
    internalTools,
    ports: {
      ...(llmAvailable
        ? {
            llm: () =>
              new DeepSeekPort({
                apiKey: config.deepseek.apiKey,
                baseUrl: config.deepseek.baseUrl,
                model: config.deepseek.model,
                timeoutMs: config.deepseek.timeoutMs,
              }),
          }
        : {}),
    },
    onEvent: (event) => bridge.emitAgentEvent(event),
    logger: (message) => console.error(`[agent] ${message}`),
  });

  bridge.setChatHandler(
    async (chatArgs, sessionId): Promise<ChatReply> =>
      agent.run({
        text: chatArgs.text,
        sessionId,
        ...(chatArgs.maxSteps ? { maxSteps: chatArgs.maxSteps } : {}),
        ...(Array.isArray(chatArgs.history) && chatArgs.history.length > 0 ? { history: chatArgs.history } : {}),
      }),
  );

  const { url: wsUrl } = await bridge.start();
  const openUrl = bridgeUrlHint(config);

  let devFile: string | null = null;
  if (config.dev) {
    devFile = join(config.projectRoot, '.scenepilot-dev.json');
    writeFileSync(
      devFile,
      `${JSON.stringify(
        {
          url: openUrl,
          ws: wsUrl,
          port: config.bridgePort,
          token: config.token,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          llmAvailable,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }

  console.error('');
  console.error('  ╭──────────────────────────────────────────────────────────────╮');
  console.error('  │  ScenePilot bridge ready                                     │');
  console.error('  ╰──────────────────────────────────────────────────────────────╯');
  console.error(`  URL      ${openUrl}`);
  console.error(`  WS       ${wsUrl}`);
  console.error(
    `  Agent    DeepSeek (${config.deepseek.model})${llmAvailable ? '' : ' · 未配置 DEEPSEEK_API_KEY'}`,
  );
  console.error(`  Traces   ${config.tracesDir}`);
  console.error(`  Reports  ${config.reportsDir}`);
  console.error('');

  console.error(
    `SCENEPILOT_READY ${JSON.stringify({
      url: openUrl,
      ws: wsUrl,
      port: config.bridgePort,
      token: config.token,
      llmAvailable,
    })}`,
  );

  const startStdio = !args.noStdio && !args.dev && (args.forceStdio || process.stdin.isTTY !== true);
  if (startStdio) {
    await startMcpStdio(runtime);
    console.error('[mcp] stdio transport ready');
  } else if (!args.dev && !args.noStdio) {
    console.error('[mcp] stdin is a TTY: MCP stdio transport skipped. Use --stdio to force it.');
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error('[scenepilot] shutting down');
    if (devFile && existsSync(devFile)) {
      try {
        unlinkSync(devFile);
      } catch {
        // ignore cleanup errors
      }
    }
    await bridge.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

main().catch((error: unknown) => {
  console.error('[scenepilot] fatal:', error);
  process.exit(1);
});
