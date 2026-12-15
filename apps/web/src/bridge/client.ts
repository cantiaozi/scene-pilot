import {
  BRIDGE_CLOSE_REPLACED,
  BRIDGE_CLOSE_UNAUTHORIZED,
  toToolError,
  type AgentEvent,
  type BridgeHelloAck,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
  type ChatArgs,
  type ChatReply,
  type HelloAckPayload,
  type ToolError,
} from '@scenepilot/protocol';
import { DEV_BRIDGE_URL, resolveBridgeUrlFor } from './url.js';

export class BridgeToolError extends Error {
  readonly toolError: ToolError;

  constructor(toolError: ToolError) {
    super(toolError.message);
    this.name = 'BridgeToolError';
    this.toolError = toolError;
  }
}

export type BridgeStatus = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'replaced' | 'error';

export interface BridgeClientOptions {
  token: string;
  url?: string;
  onStatus?: (status: BridgeStatus, detail?: string) => void;
  onAgentEvent?: (event: AgentEvent) => void;
  onHello?: (hello: HelloAckPayload) => void;
}

type SceneHandler = (op: string, args: unknown) => Promise<unknown>;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: number;
}

const DEFAULT_WS_URL = DEV_BRIDGE_URL;
const MAX_RECONNECT_ATTEMPTS = 5;

export function resolveBridgeUrl(): string {
  return resolveBridgeUrlFor({
    search: window.location.search,
    isDev: import.meta.env.DEV,
    protocol: window.location.protocol,
    host: window.location.host,
  });
}

export class BridgeClient {
  private readonly options: BridgeClientOptions;
  private socket: WebSocket | null = null;
  private status: BridgeStatus = 'idle';
  private pending = new Map<string, PendingRequest>();
  private sceneHandler: SceneHandler | null = null;
  private helloAck: HelloAckPayload | null = null;
  private connectPromise: Promise<HelloAckPayload> | null = null;
  private connectResolve: ((hello: HelloAckPayload) => void) | null = null;
  private connectReject: ((error: unknown) => void) | null = null;
  private ackTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private reconnectAttempts = 0;
  private closedByUser = false;
  private replaced = false;
  private requestSeq = 0;

  constructor(options: BridgeClientOptions) {
    this.options = options;
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  getHello(): HelloAckPayload | null {
    return this.helloAck;
  }

  registerSceneHandler(handler: SceneHandler): void {
    this.sceneHandler = handler;
  }

  async connect(): Promise<HelloAckPayload> {
    if (this.helloAck && this.socket?.readyState === WebSocket.OPEN) return this.helloAck;
    if (this.connectPromise) return this.connectPromise;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closedByUser = false;
    this.replaced = false;
    return this.open();
  }

  private open(): Promise<HelloAckPayload> {
    if (this.connectPromise) return this.connectPromise;
    this.setStatus('connecting');
    this.connectPromise = new Promise<HelloAckPayload>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.options.url ?? DEFAULT_WS_URL);
    } catch (error) {
      this.failConnect(error);
      return this.connectPromise;
    }
    this.socket = socket;

    this.ackTimer = window.setTimeout(() => {
      this.failConnect(new BridgeToolError({ code: 'TIMEOUT', message: 'WebSocket 握手超时' }));
      socket.close();
    }, 6000);

    socket.addEventListener('open', () => {
      const hello = {
        kind: 'hello' as const,
        token: this.options.token,
        viewport: {
          w: window.innerWidth,
          h: window.innerHeight,
          dpr: window.devicePixelRatio || 1,
        },
        client: { name: 'scenepilot-web', version: '0.2.0' },
      };
      socket.send(JSON.stringify(hello));
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return;
      this.handleRaw(event.data);
    });

    socket.addEventListener('close', (event) => {
      // A late close event from a socket that was already replaced by a newer
      // attempt must not tear down the current connection.
      if (this.socket !== socket) return;
      this.handleClose(event.code);
    });

    socket.addEventListener('error', () => {
      if (this.socket !== socket) return;
      if (this.status !== 'connected') {
        this.failConnect(new BridgeToolError({ code: 'BRIDGE_UNAVAILABLE', message: '无法连接 Bridge' }));
      }
    });

    return this.connectPromise;
  }

  private handleRaw(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let message: BridgeMessage;
    try {
      message = JSON.parse(raw) as BridgeMessage;
    } catch {
      return;
    }
    switch (message.kind) {
      case 'hello_ack': {
        this.helloAck = message as BridgeHelloAck;
        if (this.ackTimer !== null) window.clearTimeout(this.ackTimer);
        this.ackTimer = null;
        this.reconnectAttempts = 0;
        this.setStatus('connected');
        this.startHeartbeat();
        this.options.onHello?.(this.helloAck);
        const resolve = this.connectResolve;
        this.connectResolve = null;
        this.connectReject = null;
        this.connectPromise = null;
        resolve?.(this.helloAck);
        break;
      }
      case 'request': {
        void this.handleRequest(message as BridgeRequest);
        break;
      }
      case 'response': {
        this.handleResponse(message as BridgeResponse);
        break;
      }
      case 'event': {
        if (message.type === 'agent') {
          this.options.onAgentEvent?.(message.payload as AgentEvent);
        }
        break;
      }
      case 'ping': {
        this.send({ kind: 'pong', at: Date.now() });
        break;
      }
      default:
        break;
    }
  }

  private async handleRequest(request: BridgeRequest): Promise<void> {
    if (!this.sceneHandler) {
      this.send({
        kind: 'response',
        id: request.id,
        ok: false,
        error: { code: 'BRIDGE_UNAVAILABLE', message: '页面尚未就绪' },
      });
      return;
    }
    try {
      const payload = await this.sceneHandler(request.op, request.args);
      this.send({ kind: 'response', id: request.id, ok: true, payload });
    } catch (error) {
      this.send({ kind: 'response', id: request.id, ok: false, error: toToolError(error) });
    }
  }

  private handleResponse(response: BridgeResponse): void {
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    window.clearTimeout(pending.timer);
    if (response.ok) pending.resolve(response.payload);
    else pending.reject(new BridgeToolError(response.error ?? { code: 'INTERNAL', message: '未知错误' }));
  }

  private handleClose(code: number): void {
    if (this.ackTimer !== null) window.clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.stopHeartbeat();
    this.failConnect(new BridgeToolError({ code: 'BRIDGE_UNAVAILABLE', message: `Bridge 连接关闭 (${code})` }));
    this.rejectAllPending(new BridgeToolError({ code: 'BRIDGE_UNAVAILABLE', message: 'Bridge 连接已关闭' }));
    this.helloAck = null;
    this.socket = null;

    if (code === BRIDGE_CLOSE_UNAUTHORIZED) {
      this.setStatus('error', 'token 校验失败，请使用终端打印的带 token 链接');
      return;
    }
    if (code === BRIDGE_CLOSE_REPLACED) {
      // Another tab already owns the single browser session. Reconnecting here
      // would replace that tab, which reconnects in turn: an endless takeover
      // loop. Stop until the user explicitly takes over from this page.
      this.replaced = true;
      this.setStatus('replaced', '本页已被其他标签页接管，已停止自动重连');
      return;
    }
    if (this.closedByUser) {
      this.setStatus('idle');
      return;
    }
    this.setStatus('disconnected', '连接断开，正在重试…');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.replaced || this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) this.setStatus('error', '重连失败，请刷新页面');
      return;
    }
    const delay = Math.min(8000, 500 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.open().catch(() => {
        if (this.reconnectTimer === null) this.scheduleReconnect();
      });
    }, delay);
  }

  private failConnect(error: unknown): void {
    if (this.ackTimer !== null) window.clearTimeout(this.ackTimer);
    this.ackTimer = null;
    const reject = this.connectReject;
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;
    reject?.(error);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ kind: 'ping', at: Date.now() });
    }, 15000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) window.clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private send(message: BridgeMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private request<T>(op: string, args: unknown, timeoutMs = 15000): Promise<T> {
    if (this.socket?.readyState !== WebSocket.OPEN || this.status !== 'connected') {
      return Promise.reject(
        new BridgeToolError({
          code: 'BRIDGE_UNAVAILABLE',
          message: '浏览器尚未连接到 Bridge',
        }),
      );
    }
    this.requestSeq += 1;
    const id = `c${Date.now().toString(36)}_${this.requestSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeToolError({ code: 'TIMEOUT', message: `${op} 请求超时 (${timeoutMs}ms)` }));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ kind: 'request', id, op, args, deadlineMs: timeoutMs });
    });
  }

  chat(text: string, mode: ChatArgs['mode'], history?: ChatArgs['history']): Promise<ChatReply> {
    const args: ChatArgs = {
      text,
      mode,
      ...(history && history.length > 0 ? { history } : {}),
    };
    return this.request<ChatReply>('__chat', args, 180000);
  }

  private rejectAllPending(error: unknown): void {
    for (const pending of this.pending.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    this.rejectAllPending(new BridgeToolError({ code: 'BRIDGE_UNAVAILABLE', message: '已主动断开' }));
    this.socket?.close(1000, 'client disconnect');
    this.socket = null;
    this.helloAck = null;
    this.setStatus('idle');
  }

  private setStatus(status: BridgeStatus, detail?: string): void {
    this.status = status;
    this.options.onStatus?.(status, detail);
  }
}
