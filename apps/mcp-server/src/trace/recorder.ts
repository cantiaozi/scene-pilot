import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ErrorCode, ToolError } from '@scenepilot/protocol';

export type TraceEvent =
  | { ev: 'user'; text: string }
  | { ev: 'plan'; steps: string[] }
  | {
      ev: 'tool';
      name: string;
      args: unknown;
      durationMs: number;
      ok: boolean;
      revision?: number;
      tokens?: number;
      cached?: boolean;
      error?: ToolError;
    }
  | { ev: 'verify'; result: 'pass' | 'fail' | 'skip'; message?: string }
  | { ev: 'assistant'; text: string }
  | { ev: 'done'; status: string; steps: number; totalMs: number; tokens: number }
  | { ev: 'error'; code: ErrorCode; message: string };

export interface TraceToolCall {
  name: string;
  args: unknown;
  ok?: boolean;
}

export class TraceRecorder {
  readonly filePath: string;
  private readonly taskId: string;

  constructor(directory: string, taskId: string = randomUUID()) {
    mkdirSync(directory, { recursive: true });
    this.taskId = taskId;
    this.filePath = resolve(join(directory, `${Date.now()}-${taskId.slice(0, 8)}.jsonl`));
    writeFileSync(this.filePath, '', 'utf8');
  }

  get id(): string {
    return this.taskId;
  }

  record(event: TraceEvent): void {
    appendFileSync(this.filePath, `${JSON.stringify({ ts: Date.now(), ...event })}\n`, 'utf8');
  }
}

export function findLatestTraceFile(directory: string): string | null {
  mkdirSync(directory, { recursive: true });
  const files = readdirSync(directory)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => join(directory, name))
    .filter((path) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    })
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return files[0] ?? null;
}

export function hasReplayTrace(directory: string): boolean {
  return findLatestTraceFile(directory) !== null;
}

export function readTraceToolCalls(filePath: string): TraceToolCall[] {
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  const calls: TraceToolCall[] = [];
  for (const line of lines) {
    try {
      const event = JSON.parse(line) as { ev?: string; name?: string; args?: unknown; ok?: boolean };
      if (event.ev === 'tool' && typeof event.name === 'string') {
        calls.push({ name: event.name, args: event.args, ok: event.ok });
      }
    } catch {
      // ignore malformed lines (partial write, manual edit)
    }
  }
  return calls;
}

export function readTraceEvents(filePath: string): Array<Record<string, unknown>> {
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}
