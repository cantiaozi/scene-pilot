import type { AgentEvent } from '@scenepilot/protocol';

export interface BridgeRequestOptions {
  timeoutMs?: number;
}

/**
 * Minimal contract ToolRuntime needs. The real implementation is the WebSocket
 * server; eval uses an in-memory simulation with the same shape.
 */
export interface BridgePort {
  isConnected(): boolean;
  request<T = unknown>(op: string, args: unknown, options?: BridgeRequestOptions): Promise<T>;
  emitAgentEvent?(event: AgentEvent): void;
}
