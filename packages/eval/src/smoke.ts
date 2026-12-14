import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import {
  TOOL_NAMES,
  TOOL_NAME_PATTERN,
  toMcpToolDefinitions,
  type ToolName,
} from '@scenepilot/protocol';
import { ToolRuntime, type BridgePort } from '@scenepilot/mcp-server';
import { SimulatedBridge } from './simulatedBridge.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '../../..');

interface SmokeCase {
  name: ToolName;
  args: Record<string, unknown>;
}

const CASES: SmokeCase[] = [
  { name: 'scene_describe', args: { detail: 'full' } },
  { name: 'scene_find', args: { nameLike: 'Wing' } },
  { name: 'scene_set_visibility', args: { ids: ['e_wing_left'], visible: false } },
  { name: 'camera_set', args: { preset: 'front', fitAll: true } },
  { name: 'camera_animate', args: { preset: 'top', durationMs: 120 } },
  { name: 'field_list', args: {} },
  { name: 'field_show', args: { name: 'PressureCoefficient', colormap: 'turbo', range: [-1, 1] } },
  { name: 'slice_set', args: { enabled: true, axis: 'y', position: 0 } },
  { name: 'streamlines_configure', args: { enabled: true, width: 2, speed: 1.2 } },
  { name: 'probe_query', args: { entityId: 'e_fuselage', field: 'PressureCoefficient' } },
  { name: 'view_capture', args: { width: 1280, height: 960, views: ['front', 'top', 'left'] } },
  { name: 'report_compose', args: { title: 'Smoke Report', views: ['front', 'top', 'left'] } },
];

async function main(): Promise<void> {
  const runDir = join(projectRoot, '.tmp', 'smoke');
  mkdirSync(join(runDir, 'reports'), { recursive: true });
  const bridge = new SimulatedBridge();
  const runtime = new ToolRuntime({
    bridge,
    reportsDir: join(runDir, 'reports'),
    webUrl: 'http://localhost:5173',
    logger: () => undefined,
  });

  const definitions = toMcpToolDefinitions();
  const schemaOk =
    definitions.length === 12 &&
    definitions.every((tool) => TOOL_NAME_PATTERN.test(tool.name)) &&
    definitions.every((tool) => tool.inputSchema.type === 'object');
  console.log(`schemas: ${schemaOk ? 'PASS' : 'FAIL'} (${definitions.length} tools, all match ${TOOL_NAME_PATTERN})`);

  let failures = 0;
  console.log('');
  console.log('| # | tool | result | revision | tokens | image | duration |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  for (let i = 0; i < CASES.length; i += 1) {
    const testCase = CASES[i];
    const result = await runtime.execute(testCase.name, testCase.args);
    const image = result.image ? `${result.image.width}×${result.image.height}` : '—';
    console.log(
      `| ${i + 1} | ${testCase.name} | ${result.ok ? '✅' : `❌ ${result.error?.code}`} | r${
        result.meta.revision
      } | ${result.meta.tokensEstimate} | ${image} | ${result.meta.durationMs}ms |`,
    );
    if (!result.ok) {
      failures += 1;
      console.log(`  error: ${result.error?.message ?? ''} / ${result.error?.hint ?? ''}`);
    }
  }

  // DoD: disconnected browser must fail fast, not hang.
  const offline: BridgePort = {
    isConnected: () => false,
    request: async () => {
      throw new Error('should not be called');
    },
  };
  const offlineRuntime = new ToolRuntime({
    bridge: offline,
    reportsDir: join(runDir, 'reports'),
    webUrl: 'http://localhost:5173',
    logger: () => undefined,
  });
  const started = Date.now();
  const offlineResult = await offlineRuntime.execute('scene_describe', {});
  const offlineMs = Date.now() - started;
  const offlineOk = !offlineResult.ok && offlineResult.error?.code === 'BRIDGE_UNAVAILABLE' && offlineMs < 1000;
  console.log('');
  console.log(
    `bridge-offline: ${offlineOk ? 'PASS' : 'FAIL'} · code=${offlineResult.error?.code} · ${offlineMs}ms`,
  );

  const namesOk = CASES.every((testCase) => TOOL_NAMES.includes(testCase.name));
  console.log(`tool coverage: ${namesOk && CASES.length === TOOL_NAMES.length ? 'PASS' : 'FAIL'}`);

  if (!schemaOk || failures > 0 || !offlineOk || !namesOk) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error('[smoke] fatal', error);
  process.exitCode = 1;
});
