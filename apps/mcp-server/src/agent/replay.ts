import { ToolFailure } from '@scenepilot/protocol';
import { basename } from 'node:path';
import {
  findLatestTraceFile,
  readTraceToolCalls,
  type TraceToolCall,
} from '../trace/recorder.js';
import type { ChatPort, ChatRequest, ChatResponse } from './types.js';

function usageFor(content: string): { promptTokens: number; completionTokens: number; totalTokens: number } {
  const tokens = Math.ceil(content.length / 3);
  return { promptTokens: 0, completionTokens: tokens, totalTokens: tokens };
}

/**
 * Replay recorded tool calls (from a traces/*.jsonl file) against the live
 * scene. Used as a deterministic demo fallback and regression fixture.
 */
export class ReplayPort implements ChatPort {
  readonly id = 'replay';
  private index = 0;

  constructor(
    private readonly calls: TraceToolCall[],
    readonly sourceFile: string,
  ) {}

  async chat(_request: ChatRequest): Promise<ChatResponse> {
    if (this.index < this.calls.length) {
      const call = this.calls[this.index];
      this.index += 1;
      const content = `回放第 ${this.index}/${this.calls.length} 步：${call.name}。`;
      return {
        content,
        toolCalls: [
          {
            id: `replay_${this.index}`,
            name: call.name,
            arguments:
              call.args && typeof call.args === 'object' && !Array.isArray(call.args)
                ? (call.args as Record<string, unknown>)
                : {},
          },
        ],
        usage: usageFor(content),
      };
    }
    const content = `回放完成：共 ${this.calls.length} 步工具调用（来源 ${basename(this.sourceFile)}）。`;
    return { content, toolCalls: [], usage: usageFor(content) };
  }
}

export function createReplayPort(tracesDir: string): ReplayPort {
  const file = findLatestTraceFile(tracesDir);
  if (!file) {
    throw new ToolFailure(
      'NOT_FOUND',
      '没有可回放的轨迹',
      '先在 Mock 或 DeepSeek 模式跑一次任务，traces/ 下会生成 jsonl 轨迹。',
    );
  }
  const calls = readTraceToolCalls(file).filter((call) => call.ok !== false);
  if (calls.length === 0) {
    throw new ToolFailure(
      'PRECONDITION',
      `轨迹 ${basename(file)} 中没有成功的工具调用`,
      '请换一个包含工具调用的轨迹，或重新跑一次任务。',
    );
  }
  return new ReplayPort(calls, file);
}
