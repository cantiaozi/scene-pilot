import { ToolFailure, type ToolImage } from '@scenepilot/protocol';
import type {
  ChatMessage,
  ChatPort,
  ChatRequest,
  ChatResponse,
  ChatToolCall,
  ChatUsage,
} from './types.js';

export interface DeepSeekOptions {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  logger?: (message: string) => void;
}

interface DeepSeekToolCallRaw {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface DeepSeekResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: DeepSeekToolCallRaw[] };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string };
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through: let schema validation explain the failure to the model
  }
  return { __rawArguments: raw };
}

/**
 * `deepseek-flash` accepts images in user/tool messages as OpenAI-style
 * `image_url` content blocks (base64 data URL). Screenshots are 512×384, so
 * `detail: 'low'` keeps the per-image token cost at the low end.
 */
function imagePart(image: ToolImage): Record<string, unknown> {
  return {
    type: 'image_url',
    image_url: {
      url: `data:${image.mimeType};base64,${image.data}`,
      detail: 'low',
    },
  };
}

function toOpenAiMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === 'user') {
    return { role: 'user', content: message.content };
  }
  if (message.role === 'tool') {
    if (!message.image) {
      return {
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: message.content,
      };
    }
    return {
      role: 'tool',
      tool_call_id: message.toolCallId,
      content: [
        {
          type: 'text',
          text: `${message.content}\n[截图：本次工具执行后的真实画面，请对照用户目标核对]`,
        },
        imagePart(message.image),
      ],
    };
  }
  const out: Record<string, unknown> = {
    role: 'assistant',
    content: message.content || null,
  };
  if (message.toolCalls && message.toolCalls.length > 0) {
    out.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
      },
    }));
  }
  return out;
}

function usageFrom(response: DeepSeekResponse): ChatUsage {
  return {
    promptTokens: response.usage?.prompt_tokens ?? 0,
    completionTokens: response.usage?.completion_tokens ?? 0,
    totalTokens:
      response.usage?.total_tokens ??
      (response.usage?.prompt_tokens ?? 0) + (response.usage?.completion_tokens ?? 0),
  };
}

/**
 * DeepSeek (OpenAI-compatible) multimodal function-calling adapter.
 * Single-provider by design. Screenshots are fed back as image blocks so the
 * model can visually check each step; deterministic state assertions remain the
 * hard verification gate in verify.ts.
 */
export class DeepSeekPort implements ChatPort {
  readonly id = 'deepseek';
  private readonly options: DeepSeekOptions;
  private readonly logger: (message: string) => void;

  constructor(options: DeepSeekOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[deepseek] ${message}`));
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    if (!this.options.apiKey) {
      throw new ToolFailure(
        'PRECONDITION',
        '未配置 DEEPSEEK_API_KEY，无法使用 DeepSeek 模式',
        '请在项目根目录 .env 中设置 DEEPSEEK_API_KEY 后重启 pnpm dev；或切换到 Mock 模式。',
      );
    }

    const body = {
      model: this.options.model,
      messages: [
        { role: 'system', content: request.system },
        ...request.messages.map(toOpenAiMessage),
      ],
      tools: request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      })),
      tool_choice: 'auto',
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      stream: false,
      // Thinking mode is on by default for deepseek-flash, but it requires the
      // loop to echo reasoning_content back on every tool-call turn. This
      // handwritten loop does not carry that field, so use non-thinking mode
      // (same behaviour as the retired deepseek-chat alias).
      thinking: { type: 'disabled' },
    };

    const response = await this.callWithRetry(body);
    const message = response.choices?.[0]?.message;
    if (!message) {
      throw new ToolFailure(
        'INTERNAL',
        'DeepSeek 返回了空响应',
        '请重试一次；若持续失败，检查模型名 DEEPSEEK_MODEL 与额度。',
        response.error,
      );
    }

    const toolCalls: ChatToolCall[] = (message.tool_calls ?? []).map((call, index) => ({
      id: call.id ?? `call_${Date.now()}_${index}`,
      name: call.function?.name ?? '',
      arguments: parseToolArguments(call.function?.arguments),
    }));

    return {
      content: message.content ?? '',
      toolCalls,
      usage: usageFrom(response),
    };
  }

  private async callWithRetry(body: unknown): Promise<DeepSeekResponse> {
    const endpoint = this.options.baseUrl.includes('/chat/completions')
      ? this.options.baseUrl
      : `${this.options.baseUrl.replace(/\/$/, '')}/chat/completions`;

    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.options.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.timeoutMs),
        });

        if (!response.ok) {
          const text = (await response.text()).slice(0, 800);
          if (response.status === 401 || response.status === 403) {
            throw new ToolFailure(
              'PRECONDITION',
              `DeepSeek 鉴权失败 (${response.status})`,
              '检查 DEEPSEEK_API_KEY 是否正确、是否已过期。',
              text,
            );
          }
          if ((response.status === 429 || response.status >= 500) && attempt === 0) {
            this.logger(`HTTP ${response.status}, retrying once`);
            await new Promise((resolve) => setTimeout(resolve, 900));
            continue;
          }
          throw new ToolFailure(
            'INTERNAL',
            `DeepSeek 请求失败 (${response.status})`,
            response.status === 429
              ? '请求被限流，请稍后重试或切换到 Mock 模式。'
              : '请检查网络与 API 配置后重试。',
            text,
          );
        }

        const json = (await response.json()) as DeepSeekResponse;
        if (!json.choices || json.choices.length === 0) {
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          throw new ToolFailure('INTERNAL', 'DeepSeek 响应缺少 choices', '请重试一次。');
        }
        return json;
      } catch (error) {
        lastError = error;
        if (error instanceof ToolFailure) throw error;
        const name = error instanceof Error ? error.name : '';
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new ToolFailure(
            'TIMEOUT',
            `DeepSeek 请求超时 (${this.options.timeoutMs}ms)`,
            '请重试一次，或切换到 Mock 模式。',
          );
        }
        if (attempt === 0) {
          this.logger(`network error, retrying once: ${String(error)}`);
          await new Promise((resolve) => setTimeout(resolve, 700));
          continue;
        }
      }
    }
    throw new ToolFailure(
      'INTERNAL',
      `DeepSeek 请求失败：${lastError instanceof Error ? lastError.message : String(lastError)}`,
      '检查网络后重试；持续失败可切换 Mock 模式。',
    );
  }
}
