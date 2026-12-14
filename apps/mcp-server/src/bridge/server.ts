import {
  BRIDGE_CLOSE_PROTOCOL,
  BRIDGE_CLOSE_REPLACED,
  BRIDGE_CLOSE_UNAUTHORIZED,
  ToolFailure,
  isErrorCode,
  toToolError,
  type AgentEvent,
  type AgentMode,
  type BridgeHello,
  type BridgeHelloAck,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
  type ChatArgs,
  type ChatReply,
  type HelloAckPayload,
  type ToolError,
} from '@scenepilot/protocol';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { BridgePort, BridgeRequestOptions } from './port.js';

type Logger = (message: string) => void;

export interface BridgeModes {
  mock: boolean;
  llm: boolean;
  replay: boolean;
}

export interface BridgeServerOptions {
  port: number;
  token: string;
  webUrl: string;
  modes: () => BridgeModes;
  onChat?: (args: ChatArgs) => Promise<ChatReply>;
  logger?: Logger;
  hints?: () => string[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * Local WebSocket bridge (ADR-02): browser connects to 127.0.0.1 only, first
 * frame must carry the server-generated token. Server sends tool requests;
 * browser replies; agent events are pushed in the opposite direction.
 */
export class BridgeServer implements BridgePort {
  private readonly options: BridgeServerOptions;
  private readonly logger: Logger;
  private wss: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private authed = false;
  private sessionId = randomUUID();
  private chatChain: Promise<unknown> = Promise.resolve();
  private heartbeat: NodeJS.Timeout | null = null;
  private lastSeen = 0;

  constructor(options: BridgeServerOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[bridge] ${message}`));
  }

  get isAuthed(): boolean {
    return this.authed && this.socket?.readyState === WebSocket.OPEN;
  }

  isConnected(): boolean {
    return this.isAuthed;
  }

  setChatHandler(handler: (args: ChatArgs) => Promise<ChatReply>): void {
    this.options.onChat = handler;
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.wss) throw new Error('Bridge already started');
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: this.options.port,
      maxPayload: 32 * 1024 * 1024,
      perMessageDeflate: false,
    });
    this.wss = wss;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        wss.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        wss.off('error', onError);
        resolve();
      };
      wss.once('error', onError);
      wss.once('listening', onListening);
    });

    wss.on('connection', (socket) => this.handleConnection(socket));
    const address = wss.address();
    const actualPort = typeof address === 'object' && address ? address.port : this.options.port;
    this.heartbeat = setInterval(() => {
      if (!this.socket) return;
      if (Date.now() - this.lastSeen > 90_000) {
        this.logger('heartbeat timeout, closing browser socket');
        this.socket.close(BRIDGE_CLOSE_PROTOCOL, 'heartbeat timeout');
      } else {
        this.sendRaw({ kind: 'ping', at: Date.now() });
      }
    }, 30_000);
    this.heartbeat.unref();

    this.logger(`listening on ws://127.0.0.1:${actualPort}`);
    return { port: actualPort, url: `ws://127.0.0.1:${actualPort}` };
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.rejectPending(new ToolFailure('BRIDGE_UNAVAILABLE', 'Bridge 已关闭', '请重新启动 pnpm dev。'));
    this.socket?.close(1000, 'server shutdown');
    this.socket = null;
    this.authed = false;
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
      this.wss = null;
    });
  }

  private handleConnection(socket: WebSocket): void {
    this.logger('browser socket connected, waiting for hello');
    let greeted = false;
    const helloTimer = setTimeout(() => {
      if (!greeted) socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'hello timeout');
    }, 5000);
    helloTimer.unref();

    socket.on('message', (raw) => {
      this.lastSeen = Date.now();
      let message: BridgeMessage;
      try {
        message = JSON.parse(raw.toString()) as BridgeMessage;
      } catch {
        this.logger('dropped malformed bridge message');
        return;
      }

      if (!greeted) {
        if (message.kind !== 'hello') {
          socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'hello required');
          return;
        }
        greeted = true;
        clearTimeout(helloTimer);
        this.handleHello(socket, message as BridgeHello);
        return;
      }

      if (message.kind === 'request') {
        void this.handleBrowserRequest(socket, message as BridgeRequest);
      } else if (message.kind === 'response') {
        this.handleResponse(message as BridgeResponse);
      } else if (message.kind === 'ping') {
        this.sendRaw({ kind: 'pong', at: Date.now() });
      } else if (message.kind === 'hello') {
        socket.close(BRIDGE_CLOSE_PROTOCOL, 'duplicate hello');
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (this.socket !== socket) return;
      this.logger('browser disconnected');
      this.authed = false;
      this.socket = null;
      this.rejectPending(
        new ToolFailure('BRIDGE_UNAVAILABLE', '浏览器连接已断开', `请重新打开 ${this.options.webUrl}/?token=…`),
      );
    });

    socket.on('error', (error) => {
      this.logger(`socket error: ${error.message}`);
    });
  }

  private handleHello(socket: WebSocket, hello: BridgeHello): void {
    if (hello.token !== this.options.token) {
      this.logger('rejected browser: invalid token');
      socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'invalid token');
      return;
    }
    if (this.socket && this.socket !== socket) {
      this.socket.close(BRIDGE_CLOSE_REPLACED, 'replaced by a new session');
      this.rejectPending(new ToolFailure('CONFLICT', '页面已被新会话替换', '请使用最新打开的页面。'));
    }
    this.socket = socket;
    this.authed = true;
    this.sessionId = randomUUID();
    this.lastSeen = Date.now();

    const modes = this.options.modes();
    const ack: BridgeHelloAck = {
      kind: 'hello_ack',
      sessionId: this.sessionId,
      protocolVersion: 1,
      modes,
      hints: this.options.hints?.() ?? [],
    };
    socket.send(JSON.stringify(ack));
    this.logger(`browser authenticated (session ${this.sessionId.slice(0, 8)})`);
  }

  private async handleBrowserRequest(socket: WebSocket, request: BridgeRequest): Promise<void> {
    if (request.op !== '__chat') {
      this.respond(socket, request.id, false, undefined, {
        code: 'INVALID_ARG',
        message: `浏览器端不接受 op ${request.op}`,
        hint: '只有 __chat 可由浏览器发起。',
      });
      return;
    }
    const args = (request.args ?? {}) as ChatArgs;
    if (typeof args.text !== 'string' || args.text.trim().length === 0) {
      this.respond(socket, request.id, false, undefined, {
        code: 'INVALID_ARG',
        message: '对话内容不能为空',
        hint: '请提供自然语言指令。',
      });
      return;
    }
    if (!this.options.onChat) {
      this.respond(socket, request.id, false, undefined, {
        code: 'INTERNAL',
        message: 'Agent 未初始化',
        hint: '请重启 MCP Server。',
      });
      return;
    }

    const task = this.chatChain.then(async () => {
      try {
        const reply = await this.options.onChat!(args);
        this.respond(socket, request.id, true, reply);
      } catch (error) {
        const toolError = toToolError(error);
        this.logger(`chat failed: ${toolError.code} ${toolError.message}`);
        this.respond(socket, request.id, false, undefined, toolError);
      }
    });
    this.chatChain = task.catch(() => undefined);
    await task;
  }

  private respond(
    socket: WebSocket,
    id: string,
    ok: boolean,
    payload?: unknown,
    error?: ToolError,
  ): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    const response: BridgeResponse = { kind: 'response', id, ok };
    if (payload !== undefined) response.payload = payload;
    if (error !== undefined) response.error = error;
    socket.send(JSON.stringify(response));
  }

  private handleResponse(response: BridgeResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) {
      pending.resolve(response.payload);
      return;
    }
    const error = response.error;
    const code = error && isErrorCode(error.code) ? error.code : 'INTERNAL';
    pending.reject(
      new ToolFailure(
        code,
        error?.message ?? '浏览器返回未知错误',
        error?.hint,
        error?.details,
      ),
    );
  }

  request<T = unknown>(op: string, args: unknown, options: BridgeRequestOptions = {}): Promise<T> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(
        new ToolFailure(
          'BRIDGE_UNAVAILABLE',
          '浏览器尚未连接到 Bridge',
          `请先在浏览器打开 ${this.options.webUrl.replace(/\/$/, '')}/?token=<token>，再重试。`,
        ),
      );
    }
    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? 15_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ToolFailure('TIMEOUT', `${op} 超过 ${timeoutMs}ms 未返回`, '请降低负载或关闭流线后重试。'));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.sendRaw({
        kind: 'request',
        id,
        op,
        args,
        deadlineMs: timeoutMs,
      });
    });
  }

  emitAgentEvent(event: AgentEvent): void {
    this.sendRaw({ kind: 'event', type: 'agent', payload: event, at: event.at });
  }

  private sendRaw(message: BridgeMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private rejectPending(error: unknown): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export function availableModes(llm: boolean, replay: boolean): BridgeModes {
  return { mock: true, llm, replay };
}

export type { AgentMode, HelloAckPayload };
