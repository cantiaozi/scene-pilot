import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChatReply } from '@scenepilot/protocol';
import { AgentRunner, ToolRuntime, createMockPort } from '@scenepilot/mcp-server';
import { evaluateCase } from './evaluator.js';
import { buildMarkdown } from './report.js';
import { SimulatedBridge } from './simulatedBridge.js';
import type { CaseResult, EvalCase, EvalReport } from './types.js';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '../../..');
const casesDir = resolve(here, '../cases');
const CASE_FILES = ['a_query.json', 'b_display.json', 'c_postprocess.json', 'd_composite.json'];

function loadCases(): EvalCase[] {
  const all: EvalCase[] = [];
  for (const file of CASE_FILES) {
    const content = JSON.parse(readFileSync(join(casesDir, file), 'utf8')) as EvalCase[];
    all.push(...content);
  }
  return all;
}

function parseArgs(argv: string[]): { out: string; only: Set<string> | null; verbose: boolean } {
  const outArg = argv.find((arg) => arg.startsWith('--out='));
  const onlyArg = argv.find((arg) => arg.startsWith('--only='));
  return {
    out: outArg ? resolve(projectRoot, outArg.slice('--out='.length)) : resolve(projectRoot, 'reports/eval.md'),
    only: onlyArg
      ? new Set(
          onlyArg
            .slice('--only='.length)
            .split(',')
            .map((id) => id.trim().toUpperCase())
            .filter(Boolean),
        )
      : null,
    verbose: argv.includes('--verbose'),
  };
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function summarize(results: CaseResult[]): EvalReport {
  const passed = results.filter((result) => result.passed).length;
  const total = results.length;
  const durations = results.map((result) => result.durationMs);
  return {
    generatedAt: new Date().toISOString(),
    results,
    total,
    passed,
    successRate: total === 0 ? 0 : passed / total,
    avgSteps: total === 0 ? 0 : results.reduce((sum, result) => sum + result.steps, 0) / total,
    medianDurationMs: median(durations),
    p95DurationMs: percentile(durations, 0.95),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const allCases = loadCases();
  const cases = options.only ? allCases.filter((testCase) => options.only?.has(testCase.id)) : allCases;
  if (cases.length === 0) {
    console.error('No eval cases selected.');
    process.exitCode = 1;
    return;
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const runDir = resolve(projectRoot, '.tmp', `eval-${stamp}`);
  const tracesDir = join(runDir, 'traces');
  mkdirSync(tracesDir, { recursive: true });
  mkdirSync(join(runDir, 'reports'), { recursive: true });

  console.log(`ScenePilot eval · ${cases.length} cases · artifacts: ${runDir}`);
  const results: CaseResult[] = [];

  for (const testCase of cases) {
    const bridge = new SimulatedBridge();
    const reportsDir = join(runDir, 'reports', testCase.id);
    mkdirSync(reportsDir, { recursive: true });
    const runtime = new ToolRuntime({
      bridge,
      reportsDir,
      webUrl: 'http://localhost:5173',
      logger: () => undefined,
    });
    const agent = new AgentRunner({
      runtime,
      tracesDir,
      ports: { mock: () => createMockPort() },
      logger: () => undefined,
    });

    let reply: ChatReply;
    try {
      reply = await agent.run({
        text: testCase.instruction,
        mode: 'mock',
        taskId: testCase.id,
      });
    } catch (error) {
      reply = {
        taskId: testCase.id,
        status: 'error',
        summary: `Eval runner exception: ${error instanceof Error ? error.message : String(error)}`,
        steps: 0,
        durationMs: 0,
        llmCalls: 0,
        tokens: 0,
        error: { code: 'INTERNAL', message: String(error) },
      };
    }

    const result = evaluateCase(testCase, { bridge, reply, reportsDir });
    results.push(result);
    const icon = result.passed ? '✅' : '❌';
    console.log(
      `${icon} ${testCase.id} ${testCase.instruction} · ${result.steps} steps · ${result.durationMs}ms${
        result.passed ? '' : `\n     ${result.reasons.join('；')}`
      }`,
    );
    if (options.verbose && !result.passed) {
      console.log(`     summary: ${result.summary}`);
    }
  }

  const report = summarize(results);
  const markdown = buildMarkdown(report, {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    runDir,
  });
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, markdown, 'utf8');
  const jsonPath = options.out.replace(/\.md$/i, '.json');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('');
  console.log(
    `Success ${(report.successRate * 100).toFixed(1)}% (${report.passed}/${report.total}) · avg ${report.avgSteps.toFixed(
      2,
    )} steps · median ${Math.round(report.medianDurationMs)}ms · p95 ${Math.round(report.p95DurationMs)}ms`,
  );
  console.log(`Report: ${options.out}`);
  console.log(`JSON:   ${jsonPath}`);

  process.exitCode = report.successRate >= 0.85 ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error('[eval] fatal', error);
  process.exitCode = 1;
});
