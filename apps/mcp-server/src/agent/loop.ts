import {
  MAX_AGENT_STEPS,
  MAX_CUA_AGENT_STEPS,
  MAX_CUA_LLM_CALLS,
  MAX_LLM_CALLS,
  ToolFailure,
  errorResult,
  isWriteTool,
  toMcpToolDefinitions,
  toToolError,
  type AgentEvent,
  type AgentMode,
  type AgentTaskStatus,
  type ChatHistoryTurn,
  type ChatReply,
  type ToolError,
  type ToolResult,
} from '@scenepilot/protocol';
import { randomUUID } from 'node:crypto';
import type { ToolRuntime } from '../tools/pipeline.js';
import { TraceRecorder } from '../trace/recorder.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { verifyToolResult } from './verify.js';
import type { ChatMessage, ChatPort, ChatRequest, ChatToolSpec, ChatResponse } from './types.js';

export interface AgentPorts {
  mock: () => ChatPort;
  llm?: () => ChatPort;
  replay?: () => ChatPort;
}

/** A generic, non-domain tool such as browser computer-use. */
export interface InternalAgentTool {
  spec: ChatToolSpec;
  execute(args: Record<string, unknown>, context: { sessionId?: string }): Promise<ToolResult>;
}

export interface AgentRunnerOptions {
  runtime: ToolRuntime;
  ports: AgentPorts;
  tracesDir: string;
  internalTools?: InternalAgentTool[];
  onEvent?: (event: AgentEvent) => void;
  logger?: (message: string) => void;
  maxSteps?: number;
  maxLlmCalls?: number;
}

export interface AgentRunInput {
  text: string;
  mode?: AgentMode;
  taskId?: string;
  /** Browser session that initiated the task; tool calls are routed back to it. */
  sessionId?: string;
  /** Prior completed turns; used to resolve follow-ups such as "再执行一次". */
  history?: ChatHistoryTurn[];
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

function compactData(data: unknown): unknown {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const clone = { ...(data as Record<string, unknown>) };
    delete clone.html;
    return clone;
  }
  return data;
}

function compactResult(result: ToolResult): string {
  return JSON.stringify({
    ok: result.ok,
    data: compactData(result.data),
    digest: result.digest,
    error: result.error,
    meta: {
      revision: result.meta.revision,
      durationMs: result.meta.durationMs,
      cached: result.meta.cached ?? false,
    },
  });
}

/** Group tool calls with their tool results so context pruning never orphans a tool message. */
function pruneMessages(messages: ChatMessage[], historyCount = 0): ChatMessage[] {
  if (messages.length <= 24) return messages;
  const history = messages.slice(0, historyCount);
  const turn = messages.slice(historyCount);
  const currentUser = turn[0];
  const groups: ChatMessage[][] = [];
  for (let i = 1; i < turn.length; i += 1) {
    const message = turn[i];
    if (message.role === 'tool') {
      const last = groups[groups.length - 1];
      if (last && last[0].role === 'assistant') last.push(message);
      else groups.push([message]);
      continue;
    }
    groups.push([message]);
  }
  // Keep the latest few history turns plus the current instruction and the
  // most recent tool groups. The current instruction must survive pruning.
  const keptHistory = history.slice(-4);
  const keptGroups = groups.slice(-8).flat();
  return currentUser ? [...keptHistory, currentUser, ...keptGroups] : [...keptHistory, ...keptGroups];
}

const MAX_HISTORY_MESSAGES = 12;
const MAX_HISTORY_CHARS = 8000;
const MAX_HISTORY_MESSAGE_CHARS = 2000;

/** Defensive normalization of browser-supplied multi-turn context. */
function normalizeHistory(history: ChatHistoryTurn[] | undefined): ChatMessage[] {
  if (!Array.isArray(history)) return [];
  const cleaned: ChatMessage[] = [];
  for (const turn of history) {
    if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) continue;
    if (typeof turn.content !== 'string') continue;
    const content = turn.content.trim().slice(0, MAX_HISTORY_MESSAGE_CHARS);
    if (!content) continue;
    cleaned.push({ role: turn.role, content });
  }
  const recent = cleaned.slice(-MAX_HISTORY_MESSAGES);
  while (recent.length > 0 && recent[0].role === 'assistant') recent.shift();
  let total = recent.reduce((sum, message) => sum + message.content.length, 0);
  while (recent.length > 1 && total > MAX_HISTORY_CHARS) {
    total -= recent[0].content.length;
    recent.shift();
  }
  return recent;
}

function formatToolError(error: ToolError): string {
  return `${error.code}: ${error.message}${error.hint ? ` · ${error.hint}` : ''}`;
}

/**
 * Hand-written agent loop (ADR-04): LLM -> tool calls -> tool results -> repeat.
 * Guards: 12 tool steps / 8 LLM calls, or 24 / 16 when the browser computer-use
 * tool is available in LLM mode; 3x duplicate fingerprint (5x for computer_use);
 * 2 consecutive failures of the same tool; deterministic post-write state verification.
 */
export class AgentRunner {
  private readonly options: AgentRunnerOptions;
  private readonly logger: (message: string) => void;

  constructor(options: AgentRunnerOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[agent] ${message}`));
  }

  async run(input: AgentRunInput): Promise<ChatReply> {
    const started = Date.now();
    const taskId = input.taskId ?? randomUUID();
    const mode: AgentMode = input.mode ?? 'mock';
    const sessionId = input.sessionId;
    const internalTools = this.options.internalTools ?? [];
    const hasComputerUse = internalTools.some((tool) => tool.spec.name === 'computer_use');
    const cuaLoop = mode === 'llm' && hasComputerUse;
    const maxSteps = this.options.maxSteps ?? (cuaLoop ? MAX_CUA_AGENT_STEPS : MAX_AGENT_STEPS);
    const maxLlmCalls = this.options.maxLlmCalls ?? (cuaLoop ? MAX_CUA_LLM_CALLS : MAX_LLM_CALLS);
    const recorder = new TraceRecorder(this.options.tracesDir, taskId);

    const emit = (event: Omit<AgentEvent, 'taskId' | 'at'>): void => {
      this.options.onEvent?.({
        ...event,
        taskId,
        at: Date.now(),
        ...(sessionId ? { sessionId } : {}),
      });
    };

    let steps = 0;
    let llmCalls = 0;
    let tokens = 0;
    let status: AgentTaskStatus = 'done';
    let summary = '';
    let error: ToolError | undefined;
    let lastAssistantText = '';

    recorder.record({ ev: 'user', text: input.text });
    this.options.runtime.setRecorder(recorder);

    try {
      let port: ChatPort;
      try {
        port = this.selectPort(mode);
      } catch (selectionError) {
        error = toToolError(selectionError);
        status = 'error';
        summary = error.message;
        emit({ type: 'error', message: formatToolError(error) });
        return this.finishReply({
          taskId,
          status,
          summary,
          steps,
          started,
          llmCalls,
          tokens,
          recorder,
          error,
          emit,
        });
      }

      const tools: ChatToolSpec[] = [
        ...toMcpToolDefinitions().map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        })),
        ...internalTools.map((tool) => tool.spec),
      ];
      const historyMessages = normalizeHistory(input.history);
      const messages: ChatMessage[] = [...historyMessages, { role: 'user', content: input.text }];
      const historyCount = historyMessages.length;
      const fingerprints: string[] = [];
      const failureByTool = new Map<string, number>();
      let verifyFailures = 0;

      for (let iteration = 0; iteration < maxLlmCalls; iteration += 1) {
        if (steps >= maxSteps) {
          status = 'aborted';
          error = {
            code: 'STEP_LIMIT',
            message: `已达到 ${maxSteps} 步工具调用上限`,
            hint: '请总结当前进展，并把任务拆小后重试。',
          };
          break;
        }

        emit({
          type: 'status',
          message: iteration === 0 ? '解析意图，规划步骤…' : `执行中（第 ${steps} 步）…`,
          status: 'done',
        });

        let response: ChatResponse;
        try {
          const request: ChatRequest = {
            system: SYSTEM_PROMPT,
            messages: pruneMessages(messages, historyCount),
            tools,
            temperature: 0.2,
            maxTokens: 1200,
          };
          response = await port.chat(request);
        } catch (chatError) {
          error = toToolError(chatError);
          status = 'error';
          summary = error.message;
          this.logger(`llm error: ${formatToolError(error)}`);
          emit({ type: 'error', message: formatToolError(error) });
          break;
        }

        llmCalls += 1;
        tokens += response.usage.totalTokens;
        if (response.content) {
          lastAssistantText = response.content;
          emit({ type: 'assistant', message: response.content });
          recorder.record({ ev: 'assistant', text: response.content });
        }

        if (response.toolCalls.length === 0) {
          summary = response.content || lastAssistantText;
          break;
        }

        messages.push({
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
        });

        const corrections: string[] = [];
        let aborted = false;

        for (const call of response.toolCalls) {
          if (steps >= maxSteps) {
            status = 'aborted';
            error = {
              code: 'STEP_LIMIT',
              message: `已达到 ${maxSteps} 步工具调用上限`,
              hint: '请总结当前进展，并把任务拆小后重试。',
            };
            aborted = true;
            break;
          }
          steps += 1;

          const fingerprint = `${call.name}:${stableStringify(call.arguments)}`;
          fingerprints.push(fingerprint);
          const repeats = fingerprints.filter((item) => item === fingerprint).length;
          const repeatLimit = call.name === 'computer_use' ? 5 : 3;
          if (repeats >= repeatLimit) {
            status = 'aborted';
            error = {
              code: 'LOOP_DETECTED',
              message: `检测到重复调用：${call.name} 相同参数已出现 ${repeats} 次`,
              hint: '请换一种参数或思路；必要时向用户请求澄清。',
            };
            emit({ type: 'error', message: formatToolError(error) });
            aborted = true;
            break;
          }

          emit({
            type: 'tool_start',
            tool: call.name,
            args: call.arguments,
            step: steps,
            message: `调用 ${call.name}`,
          });

          const internal = internalTools.find((tool) => tool.spec.name === call.name);
          let result: ToolResult;
          if (internal) {
            try {
              result = await internal.execute(call.arguments, {
                ...(sessionId ? { sessionId } : {}),
              });
            } catch (internalError) {
              result = errorResult(toToolError(internalError), { revision: 0, durationMs: 0 });
            }
            recorder.record({
              ev: 'tool',
              name: call.name,
              args: call.arguments,
              durationMs: result.meta.durationMs,
              ok: result.ok,
              revision: result.meta.revision,
              ...(result.meta.tokensEstimate ? { tokens: result.meta.tokensEstimate } : {}),
              ...(result.error ? { error: result.error } : {}),
            });
          } else {
            result = await this.options.runtime.execute(call.name, call.arguments, {
              ...(sessionId ? { sessionId } : {}),
              recorder,
            });
          }
          tokens += result.meta.tokensEstimate;

          emit({
            type: 'tool_end',
            tool: call.name,
            step: steps,
            ok: result.ok,
            durationMs: result.meta.durationMs,
            revision: result.meta.revision,
            result: {
              ok: result.ok,
              data: compactData(result.data),
              error: result.error,
              meta: result.meta,
            },
            ...(result.image ? { image: result.image } : {}),
            message: result.ok ? `${call.name} 完成` : `${call.name} 失败`,
          });

          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: compactResult(result),
            ...(result.image ? { image: result.image } : {}),
          });

          if (!result.ok) {
            const failures = (failureByTool.get(call.name) ?? 0) + 1;
            failureByTool.set(call.name, failures);
            if (failures >= 2) {
              status = 'aborted';
              error = result.error ?? {
                code: 'INTERNAL',
                message: `${call.name} 连续失败`,
                hint: '请换一种思路或请求用户澄清。',
              };
              emit({ type: 'error', message: formatToolError(error) });
              aborted = true;
              break;
            }
            continue;
          }
          failureByTool.delete(call.name);

          if (isWriteTool(call.name) && call.name !== 'report_compose') {
            const verdict = verifyToolResult(call.name, call.arguments, result);
            emit({
              type: 'verify',
              ok: verdict.ok,
              message: verdict.message,
              step: steps,
            });
            recorder.record({ ev: 'verify', result: verdict.ok ? 'pass' : 'fail', message: verdict.message });
            if (!verdict.ok) {
              verifyFailures += 1;
              corrections.push(
                `自检未通过（${call.name}）：${verdict.message}。请先调用 scene_describe 确认状态，修正后再继续，不要重复同样的参数。`,
              );
              if (verifyFailures > 3) {
                status = 'aborted';
                error = {
                  code: 'INTERNAL',
                  message: '连续多次自检未通过',
                  hint: '请重新读取场景状态，或向用户请求澄清。',
                };
                aborted = true;
                break;
              }
            }
          }
        }

        if (corrections.length > 0) {
          for (const correction of corrections) messages.push({ role: 'user', content: correction });
        }
        if (aborted) break;
      }

      if (status === 'done' && !summary) {
        if (steps >= maxSteps) {
          status = 'aborted';
          error = {
            code: 'STEP_LIMIT',
            message: `已达到 ${maxSteps} 步工具调用上限`,
            hint: '请总结当前进展，并把任务拆小后重试。',
          };
        } else if (llmCalls >= maxLlmCalls) {
          status = 'aborted';
          error = {
            code: 'STEP_LIMIT',
            message: `已达到 ${maxLlmCalls} 次 LLM 调用上限`,
            hint: '请把任务拆小后重试。',
          };
        }
      }

      if (!summary) {
        summary =
          lastAssistantText ||
          (status === 'done'
            ? `已完成 ${steps} 步操作。`
            : error?.message ?? '任务中止。');
      }
      if (/需要澄清/.test(summary) && status === 'done') status = 'clarify';
      if (error && status !== 'done') {
        emit({ type: 'error', message: formatToolError(error) });
      }

      return this.finishReply({
        taskId,
        status,
        summary,
        steps,
        started,
        llmCalls,
        tokens,
        recorder,
        error,
        emit,
      });
    } finally {
      this.options.runtime.setRecorder(null);
    }
  }

  private selectPort(mode: AgentMode): ChatPort {
    if (mode === 'llm') {
      if (!this.options.ports.llm) {
        throw new ToolFailure(
          'PRECONDITION',
          'DeepSeek 模式不可用',
          '请在 .env 配置 DEEPSEEK_API_KEY 后重启 pnpm dev，或切换到 Mock 模式。',
        );
      }
      return this.options.ports.llm();
    }
    if (mode === 'replay') {
      if (!this.options.ports.replay) {
        throw new ToolFailure(
          'PRECONDITION',
          'Replay 模式不可用',
          '先在 Mock 或 DeepSeek 模式跑一次任务，生成 traces/*.jsonl。',
        );
      }
      return this.options.ports.replay();
    }
    return this.options.ports.mock();
  }

  private finishReply(args: {
    taskId: string;
    status: AgentTaskStatus;
    summary: string;
    steps: number;
    started: number;
    llmCalls: number;
    tokens: number;
    recorder: TraceRecorder;
    error?: ToolError;
    emit: (event: Omit<AgentEvent, 'taskId' | 'at'>) => void;
  }): ChatReply {
    const durationMs = Date.now() - args.started;
    args.recorder.record({
      ev: 'done',
      status: args.status,
      steps: args.steps,
      totalMs: durationMs,
      tokens: args.tokens,
    });
    if (args.error) {
      args.recorder.record({ ev: 'error', code: args.error.code, message: args.error.message });
    }
    args.emit({
      type: 'done',
      status: args.status,
      message: args.summary,
      steps: args.steps,
    });
    const reply: ChatReply = {
      taskId: args.taskId,
      status: args.status,
      summary: args.summary,
      steps: args.steps,
      durationMs,
      llmCalls: args.llmCalls,
      tokens: args.tokens,
      traceFile: args.recorder.filePath,
    };
    if (args.error) reply.error = args.error;
    return reply;
  }
}
