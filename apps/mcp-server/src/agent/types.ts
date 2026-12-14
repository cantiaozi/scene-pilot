import type { JsonSchemaObject, ToolImage } from '@scenepilot/protocol';

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ChatToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; image?: ToolImage };

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatRequest {
  system: string;
  messages: ChatMessage[];
  tools: ChatToolSpec[];
  temperature: number;
  maxTokens: number;
}

export interface ChatResponse {
  content: string;
  toolCalls: ChatToolCall[];
  usage: ChatUsage;
}

export interface ChatPort {
  readonly id: string;
  chat(request: ChatRequest): Promise<ChatResponse>;
}

export function emptyUsage(): ChatUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}
