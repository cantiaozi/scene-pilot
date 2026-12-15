import {
  BRIDGE_CLOSE_PROTOCOL,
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
  /** Bind interface; defaults to 127.0.0.1. Use 0.0.0.0 only behind a trusted network/proxy. */
  host?: string;
  port: number;
  token: string;
  webUrl: string;
  modes: () => BridgeModes;
  /** `sessionId` identifies the page that asked for the chat turn. */
  onChat?: (args: ChatArgs, sessionId: string) => Promise<ChatReply>;
  logger?: Logger;
  hints?: () => string[];
  /** Upper bound on simultaneously connected browser pages. */
  maxSessions?: number;
}

interface PendingRequest {
  sessionId: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

interface ClientSession {
  id: string;
  socket: WebSocket;
  lastSeen: number;
  /** Chat turns are serialized per page, not globally. */
  chatChain: Promise<unknown>;
}

const DEFAULT_MAX_SESSIONS = 16;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 90_000;

/**
 * Local WebSocket bridge (ADR-02): by default binds 127.0.0.1, first frame must
 * carry the server-generated token. Server sends tool requests;
 * browser replies; agent events are pushed in the opposite direction.
 *
 * Multiple pages may be connected at once (one session per page). Tool calls
 * carrying a `sessionId` are routed to that page; calls without one fall back
 * to the single connected page and are rejected as ambiguous when several are
 * connected — which keeps the MCP (stdio) path one-to-one.
 */
export class BridgeServer implements BridgePort {
  private readonly options: BridgeServerOptions;
  private readonly logger: Logger;
  private readonly host: string;
  private readonly maxSessions: number;
  private wss: WebSocketServer | null = null;
  private clients = new Map<string, ClientSession>();
  private pending = new Map<string, PendingRequest>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(options: BridgeServerOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[bridge] ${message}`));
    this.host = options.host?.trim() || '127.0.0.1';
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  get sessionCount(): number {
    return this.clients.size;
  }

  isConnected(): boolean {
    for (const client of this.clients.values()) {
      if (client.socket.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  setChatHandler(handler: (args: ChatArgs, sessionId: string) => Promise<ChatReply>): void {
    this.options.onChat = handler;
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.wss) throw new Error('Bridge already started');
    const wss = new WebSocketServer({
      host: this.host,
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
    this.heartbeat = setInterval(() => this.sweepSessions(), HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref();

    const displayHost = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    this.logger(`listening on ws://${this.host}:${actualPort}`);
    return { port: actualPort, url: `ws://${displayHost}:${actualPort}` };
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.rejectAllPending(new ToolFailure('BRIDGE_UNAVAILABLE', 'Bridge 已关闭', '请重新启动 pnpm dev。'));
    for (const client of this.clients.values()) {
      client.socket.close(1000, 'server shutdown');
    }
    this.clients.clear();
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
      this.wss = null;
    });
  }

  private sweepSessions(): void {
    const now = Date.now();
    for (const client of [...this.clients.values()]) {
      if (now - client.lastSeen > HEARTBEAT_TIMEOUT_MS) {
        this.logger(`heartbeat timeout, closing session ${client.id.slice(0, 8)}`);
        client.socket.close(BRIDGE_CLOSE_PROTOCOL, 'heartbeat timeout');
        continue;
      }
      this.sendTo(client, { kind: 'ping', at: now });
    }
  }

  private handleConnection(socket: WebSocket): void {
    this.logger('browser socket connected, waiting for hello');
    let session: ClientSession | null = null;
    const helloTimer = setTimeout(() => {
      if (!session) socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'hello timeout');
    }, 5000);
    helloTimer.unref();

    socket.on('message', (raw) => {
      let message: BridgeMessage;
      try {
        message = JSON.parse(raw.toString()) as BridgeMessage;
      } catch {
        this.logger('dropped malformed bridge message');
        return;
      }

      if (!session) {
        if (message.kind !== 'hello') {
          socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'hello required');
          return;
        }
        clearTimeout(helloTimer);
        session = this.handleHello(socket, message as BridgeHello);
        return;
      }

      session.lastSeen = Date.now();

      if (message.kind === 'request') {
        void this.handleBrowserRequest(session, message as BridgeRequest);
      } else if (message.kind === 'response') {
        this.handleResponse(session, message as BridgeResponse);
      } else if (message.kind === 'ping') {
        socket.send(JSON.stringify({ kind: 'pong', at: Date.now() }));
      } else if (message.kind === 'hello') {
        socket.close(BRIDGE_CLOSE_PROTOCOL, 'duplicate hello');
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      if (!session) return;
      this.removeSession(session, 'browser disconnected');
    });

    socket.on('error', (error) => {
      this.logger(`socket error: ${error.message}`);
    });
  }

  private handleHello(socket: WebSocket, hello: BridgeHello): ClientSession | null {
    if (hello.token !== this.options.token) {
      this.logger('rejected browser: invalid token');
      socket.close(BRIDGE_CLOSE_UNAUTHORIZED, 'invalid token');
      return null;
    }
    if (this.clients.size >= this.maxSessions) {
      this.logger(`rejected browser: session limit ${this.maxSessions} reached`);
      socket.close(BRIDGE_CLOSE_PROTOCOL, 'too many sessions');
      return null;
    }

    const session: ClientSession = {
      id: randomUUID(),
      socket,
      lastSeen: Date.now(),
      chatChain: Promise.resolve(),
    };
    this.clients.set(session.id, session);

    const modes = this.options.modes();
    const ack: BridgeHelloAck = {
      kind: 'hello_ack',
      sessionId: session.id,
      protocolVersion: 1,
      modes,
      hints: this.options.hints?.() ?? [],
    };
    socket.send(JSON.stringify(ack));
    this.logger(
      `browser authenticated (session ${session.id.slice(0, 8)}, ${this.clients.size} connected)`,
    );
    return session;
  }

  private removeSession(session: ClientSession, reason: string): void {
    if (!this.clients.delete(session.id)) return;
    this.rejectPendingFor(
      session.id,
      new ToolFailure(
        'BRIDGE_UNAVAILABLE',
        '浏览器连接已断开',
        `请重新打开 ${this.options.webUrl}/?token=…`,
      ),
    );
    this.logger(
      `${reason} (session ${session.id.slice(0, 8)}, ${this.clients.size} remaining)`,
    );
  }

  private async handleBrowserRequest(session: ClientSession, request: BridgeRequest): Promise<void> {
    if (request.op !== '__chat') {
      this.respond(session.socket, request.id, false, undefined, {
        code: 'INVALID_ARG',
        message: `浏览器端不接受 op ${request.op}`,
        hint: '只有 __chat 可由浏览器发起。',
      });
      return;
    }
    const args = (request.args ?? {}) as ChatArgs;
    if (typeof args.text !== 'string' || args.text.trim().length === 0) {
      this.respond(session.socket, request.id, false, undefined, {
        code: 'INVALID_ARG',
        message: '对话内容不能为空',
        hint: '请提供自然语言指令。',
      });
      return;
    }
    if (!this.options.onChat) {
      this.respond(session.socket, request.id, false, undefined, {
        code: 'INTERNAL',
        message: 'Agent 未初始化',
        hint: '请重启 MCP Server。',
      });
      return;
    }

    const task = session.chatChain.then(async () => {
      try {
        const reply = await this.options.onChat!(args, session.id);
        this.respond(session.socket, request.id, true, reply);
      } catch (error) {
        const toolError = toToolError(error);
        this.logger(`chat failed: ${toolError.code} ${toolError.message}`);
        this.respond(session.socket, request.id, false, undefined, toolError);
      }
    });
    session.chatChain = task.catch(() => undefined);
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

  private handleResponse(session: ClientSession, response: BridgeResponse): void {
    const pending = this.pending.get(response.id);
    // A page may only answer requests addressed to its own session.
    if (!pending || pending.sessionId !== session.id) return;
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
    let session: ClientSession;
    try {
      session = this.pickSession(op, options.sessionId);
    } catch (error) {
      // Callers rely on a rejected promise, never a synchronous throw.
      return Promise.reject(error);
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
        sessionId: session.id,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.sendTo(session, {
        kind: 'request',
        id,
        op,
        args,
        sessionId: session.id,
        deadlineMs: timeoutMs,
      });
    });
  }

  emitAgentEvent(event: AgentEvent): void {
    const message: BridgeMessage = { kind: 'event', type: 'agent', payload: event, at: event.at };
    if (event.sessionId) {
      const target = this.clients.get(event.sessionId);
      if (target) {
        this.sendTo(target, message);
        return;
      }
    }
    this.broadcast(message);
  }

  /** Resolve the browser page a request should go to, or explain why it cannot. */
  private pickSession(op: string, sessionId?: string): ClientSession {
    if (sessionId) {
      const client = this.clients.get(sessionId);
      if (client && client.socket.readyState === WebSocket.OPEN) return client;
      throw new ToolFailure(
        'BRIDGE_UNAVAILABLE',
        `浏览器会话 ${sessionId.slice(0, 8)} 已断开`,
        '请重新打开页面后再试。',
      );
    }
    const live = [...this.clients.values()].filter(
      (client) => client.socket.readyState === WebSocket.OPEN,
    );
    if (live.length === 1) return live[0] as ClientSession;
    if (live.length === 0) {
      throw new ToolFailure(
        'BRIDGE_UNAVAILABLE',
        '浏览器尚未连接到 Bridge',
        `请先在浏览器打开 ${this.options.webUrl.replace(/\/$/, '')}/?token=<token>，再重试。工具不会挂起等待。`,
      );
    }
    throw new ToolFailure(
      'CONFLICT',
      `检测到 ${live.length} 个浏览器会话，无法确定 ${op} 的目标页面`,
      '网页对话会自动携带会话 id；MCP（stdio）模式下请只保留一个页面。',
    );
  }

  private sendTo(session: ClientSession, message: BridgeMessage): void {
    if (session.socket.readyState === WebSocket.OPEN) {
      session.socket.send(JSON.stringify(message));
    }
  }

  private broadcast(message: BridgeMessage): void {
    const raw = JSON.stringify(message);
    for (const client of this.clients.values()) {
      if (client.socket.readyState === WebSocket.OPEN) client.socket.send(raw);
    }
  }

  private rejectPendingFor(sessionId: string, error: unknown): void {
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private rejectAllPending(error: unknown): void {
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
