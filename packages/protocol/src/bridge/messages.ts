import type { ToolError } from '../errors.js';
import type { ToolImage } from '../tools/envelope.js';
import type { ToolName } from '../tools/names.js';

export type AgentMode = 'mock' | 'llm' | 'replay';

export type AgentEventType =
  | 'status'
  | 'assistant'
  | 'tool_start'
  | 'tool_end'
  | 'verify'
  | 'done'
  | 'error';

export interface AgentEvent {
  taskId: string;
  /** Target browser session; omitted means "broadcast to every connected page". */
  sessionId?: string;
  type: AgentEventType;
  at: number;
  message?: string;
  tool?: string;
  args?: unknown;
  durationMs?: number;
  ok?: boolean;
  revision?: number;
  image?: ToolImage;
  result?: unknown;
  step?: number;
  steps?: number;
  status?: AgentTaskStatus;
}

export type AgentTaskStatus = 'done' | 'aborted' | 'clarify' | 'error';

/** Prior completed chat turns, oldest first. Tool calls/results are not included. */
export interface ChatHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatArgs {
  text: string;
  mode?: AgentMode;
  maxSteps?: number;
  /** Optional multi-turn context supplied by the chat panel. */
  history?: ChatHistoryTurn[];
}

export interface ChatReply {
  taskId: string;
  status: AgentTaskStatus;
  summary: string;
  steps: number;
  durationMs: number;
  llmCalls: number;
  tokens: number;
  traceFile?: string;
  error?: ToolError;
}

export interface HelloPayload {
  token: string;
  viewport: { w: number; h: number; dpr: number };
  client?: { name: string; version: string };
}

export interface HelloAckPayload {
  sessionId: string;
  protocolVersion: number;
  modes: { mock: boolean; llm: boolean; replay: boolean };
  model?: { id: string; name: string; unit: string; upAxis: string };
  hints?: string[];
}

export type BridgeRequestOp = ToolName | string;

export interface BridgeRequest {
  kind: 'request';
  id: string;
  op: BridgeRequestOp;
  args: unknown;
  /** Browser session the request is addressed to (server → browser only). */
  sessionId?: string;
  deadlineMs?: number;
}

export interface BridgeResponse {
  kind: 'response';
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: ToolError;
}

export type BridgeEventType = 'state' | 'agent' | 'log' | 'hello' | 'pong';

export interface BridgeEvent {
  kind: 'event';
  type: BridgeEventType;
  payload?: unknown;
  at?: number;
}

export interface BridgeHello {
  kind: 'hello';
  token: string;
  viewport: { w: number; h: number; dpr: number };
  client?: { name: string; version: string };
}

export interface BridgeHelloAck {
  kind: 'hello_ack';
  sessionId: string;
  protocolVersion: number;
  modes: { mock: boolean; llm: boolean; replay: boolean };
  model?: { id: string; name: string; unit: string; upAxis: string };
  hints?: string[];
}

export interface BridgePing {
  kind: 'ping';
  at: number;
}

export interface BridgePong {
  kind: 'pong';
  at: number;
}

export type BridgeMessage =
  | BridgeHello
  | BridgeHelloAck
  | BridgeRequest
  | BridgeResponse
  | BridgeEvent
  | BridgePing
  | BridgePong;

export interface BridgeSnapshot {
  state: unknown;
  digest: unknown;
}

export const BRIDGE_CLOSE_UNAUTHORIZED = 4001;
export const BRIDGE_CLOSE_REPLACED = 4002;
export const BRIDGE_CLOSE_PROTOCOL = 4003;

export function agentEvent(event: Omit<AgentEvent, 'at'>): AgentEvent {
  return { ...event, at: Date.now() };
}
