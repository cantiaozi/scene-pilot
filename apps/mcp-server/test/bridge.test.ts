import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ChatReply } from '@scenepilot/protocol';
import { BridgeServer } from '../src/core.js';

interface MessageQueue {
  next<T = Record<string, unknown>>(timeoutMs?: number): Promise<T>;
}

function queueOf(socket: WebSocket): MessageQueue {
  const buffered: unknown[] = [];
  const waiters: Array<{ resolve: (value: unknown) => void; timer: NodeJS.Timeout }> = [];
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString()) as unknown;
    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      buffered.push(message);
    }
  });
  return {
    next<T = Record<string, unknown>>(timeoutMs = 3000): Promise<T> {
      if (buffered.length > 0) return Promise.resolve(buffered.shift() as T);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((item) => item.timer === timer);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('timed out waiting for bridge message'));
        }, timeoutMs);
        waiters.push({ resolve: resolve as (value: unknown) => void, timer });
      });
    },
  };
}

function openClient(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.once('close', (code) => resolve(code));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const servers: BridgeServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop().catch(() => undefined)));
});

describe('WebSocket bridge', () => {
  it('authenticates, pairs requests, emits events and rejects bad tokens', async () => {
    const reply: ChatReply = {
      taskId: 'task_test',
      status: 'done',
      summary: 'ok',
      steps: 1,
      durationMs: 1,
      llmCalls: 0,
      tokens: 0,
    };
    let seenChat: Record<string, unknown> | null = null;
    const server = new BridgeServer({
      port: 0,
      token: 'secret-token',
      webUrl: 'http://localhost:5173',
      modes: () => ({ mock: true, llm: true, replay: false }),
      onChat: async (args) => {
        seenChat = args as unknown as Record<string, unknown>;
        return reply;
      },
      logger: () => undefined,
    });
    servers.push(server);

    const { port } = await server.start();
    expect(port).toBeGreaterThan(0);
    const url = `ws://127.0.0.1:${port}`;

    const rejected = await openClient(url);
    const rejectedClose = closeCode(rejected);
    rejected.send(
      JSON.stringify({ kind: 'hello', token: 'wrong', viewport: { w: 800, h: 600, dpr: 1 } }),
    );
    await expect(rejectedClose).resolves.toBe(4001);

    const client = await openClient(url);
    const queue = queueOf(client);
    client.send(
      JSON.stringify({ kind: 'hello', token: 'secret-token', viewport: { w: 1280, h: 720, dpr: 1 } }),
    );
    const ack = await queue.next<Record<string, unknown>>();
    expect(ack.kind).toBe('hello_ack');
    expect((ack.modes as { llm: boolean }).llm).toBe(true);

    const pending = server.request<{ value: number }>('scene_describe', { detail: 'full' }, { timeoutMs: 2000 });
    const request = await queue.next<{ kind: string; id: string; op: string }>();
    expect(request.kind).toBe('request');
    expect(request.op).toBe('scene_describe');
    client.send(
      JSON.stringify({ kind: 'response', id: request.id, ok: true, payload: { value: 42 } }),
    );
    await expect(pending).resolves.toEqual({ value: 42 });

    server.emitAgentEvent({ taskId: 'task_test', type: 'status', at: Date.now(), message: 'hello' });
    const event = await queue.next<{ kind: string; type: string; payload: { message: string } }>();
    expect(event.kind).toBe('event');
    expect(event.type).toBe('agent');
    expect(event.payload.message).toBe('hello');

    client.send(
      JSON.stringify({
        kind: 'request',
        id: 'chat_1',
        op: '__chat',
        args: {
          text: '再执行一次上一条命令',
          mode: 'mock',
          history: [{ role: 'user', content: '只看机身。' }],
        },
      }),
    );
    const chatResponse = await queue.next<{ kind: string; ok: boolean; payload: ChatReply }>();
    expect(chatResponse.kind).toBe('response');
    expect(chatResponse.ok).toBe(true);
    expect(chatResponse.payload.summary).toBe('ok');
    expect(seenChat).toMatchObject({
      text: '再执行一次上一条命令',
      history: [{ role: 'user', content: '只看机身。' }],
    });

    const closed = closeCode(client);
    client.close();
    await closed;
    await waitFor(() => !server.isConnected());

    const started = Date.now();
    await expect(server.request('scene_describe', {})).rejects.toMatchObject({
      code: 'BRIDGE_UNAVAILABLE',
    });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('rejects concurrent browser sessions and keeps the newest', async () => {
    const server = new BridgeServer({
      port: 0,
      token: 'token-2',
      webUrl: 'http://localhost:5173',
      modes: () => ({ mock: true, llm: false, replay: true }),
      logger: () => undefined,
    });
    servers.push(server);
    const { port } = await server.start();
    const url = `ws://127.0.0.1:${port}`;

    const first = await openClient(url);
    const firstQueue = queueOf(first);
    first.send(JSON.stringify({ kind: 'hello', token: 'token-2', viewport: { w: 800, h: 600, dpr: 1 } }));
    await firstQueue.next();

    const second = await openClient(url);
    const secondQueue = queueOf(second);
    const firstClosed = closeCode(first);
    second.send(JSON.stringify({ kind: 'hello', token: 'token-2', viewport: { w: 800, h: 600, dpr: 1 } }));
    await secondQueue.next();
    await expect(firstClosed).resolves.toBe(4002);
    expect(server.isConnected()).toBe(true);
  });
});
