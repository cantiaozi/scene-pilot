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
    let seenSession: string | null = null;
    const server = new BridgeServer({
      port: 0,
      token: 'secret-token',
      webUrl: 'http://localhost:5173',
      modes: () => ({ mock: true, llm: true, replay: false }),
      onChat: async (args, sessionId) => {
        seenChat = args as unknown as Record<string, unknown>;
        seenSession = sessionId;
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
    expect(typeof ack.sessionId).toBe('string');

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
    expect(seenSession).toBe(ack.sessionId);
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

  async function startServerWithTwoPages(token: string): Promise<{
    server: BridgeServer;
    first: WebSocket;
    second: WebSocket;
    firstSession: string;
    secondSession: string;
    firstQueue: MessageQueue;
    secondQueue: MessageQueue;
  }> {
    const server = new BridgeServer({
      port: 0,
      token,
      webUrl: 'http://localhost:5173',
      modes: () => ({ mock: true, llm: false, replay: true }),
      logger: () => undefined,
    });
    servers.push(server);
    const { port } = await server.start();
    const url = `ws://127.0.0.1:${port}`;

    const first = await openClient(url);
    const firstQueue = queueOf(first);
    first.send(JSON.stringify({ kind: 'hello', token, viewport: { w: 800, h: 600, dpr: 1 } }));
    const firstAck = await firstQueue.next<{ sessionId: string }>();

    const second = await openClient(url);
    const secondQueue = queueOf(second);
    second.send(JSON.stringify({ kind: 'hello', token, viewport: { w: 800, h: 600, dpr: 1 } }));
    const secondAck = await secondQueue.next<{ sessionId: string }>();

    return {
      server,
      first,
      second,
      firstSession: firstAck.sessionId,
      secondSession: secondAck.sessionId,
      firstQueue,
      secondQueue,
    };
  }

  it('keeps several browser pages side by side and routes requests by session id', async () => {
    const { server, first, second, secondSession, secondQueue } =
      await startServerWithTwoPages('token-2');

    expect(server.sessionCount).toBe(2);
    expect(server.isConnected()).toBe(true);

    const pending = server.request<{ value: number }>(
      'scene_describe',
      {},
      { sessionId: secondSession, timeoutMs: 2000 },
    );
    const request = await secondQueue.next<{ id: string; sessionId?: string }>();
    expect(request.sessionId).toBe(secondSession);

    // A response from a different page must not satisfy the request.
    first.send(JSON.stringify({ kind: 'response', id: request.id, ok: true, payload: { value: 0 } }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    second.send(
      JSON.stringify({ kind: 'response', id: request.id, ok: true, payload: { value: 7 } }),
    );
    await expect(pending).resolves.toEqual({ value: 7 });
  });

  it('rejects ambiguous tool calls when several pages are connected', async () => {
    const { server } = await startServerWithTwoPages('token-3');
    await expect(server.request('scene_describe', {})).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('fails only the pending calls of the page that disconnected', async () => {
    const { server, first, firstSession, secondSession, firstQueue } =
      await startServerWithTwoPages('token-4');

    const pending = server.request('scene_describe', {}, { sessionId: firstSession, timeoutMs: 5000 });
    await firstQueue.next();

    const stillAlive = server.request('scene_describe', {}, {
      sessionId: secondSession,
      timeoutMs: 5000,
    });

    const closed = closeCode(first);
    first.close();
    await closed;

    await expect(pending).rejects.toMatchObject({ code: 'BRIDGE_UNAVAILABLE' });
    expect(server.sessionCount).toBe(1);
    expect(server.isConnected()).toBe(true);
    stillAlive.catch(() => undefined);
  });

  it('delivers agent events only to the addressed page', async () => {
    const { server, firstSession, firstQueue, secondQueue } =
      await startServerWithTwoPages('token-5');

    server.emitAgentEvent({
      taskId: 'task_scoped',
      sessionId: firstSession,
      type: 'status',
      at: Date.now(),
      message: 'scoped',
    });

    const event = await firstQueue.next<{ payload: { message: string } }>();
    expect(event.payload.message).toBe('scoped');
    await expect(secondQueue.next(150)).rejects.toThrow();
  });

  it('serializes chat turns per page but lets pages run concurrently', async () => {
    const started: string[] = [];
    const server = new BridgeServer({
      port: 0,
      token: 'token-6',
      webUrl: 'http://localhost:5173',
      modes: () => ({ mock: true, llm: false, replay: false }),
      onChat: async (_args, sessionId) => {
        started.push(sessionId);
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          taskId: `task_${started.length}`,
          status: 'done' as const,
          summary: 'ok',
          steps: 1,
          durationMs: 1,
          llmCalls: 0,
          tokens: 0,
        };
      },
      logger: () => undefined,
    });
    servers.push(server);
    const { port } = await server.start();
    const url = `ws://127.0.0.1:${port}`;

    const pageA = await openClient(url);
    const queueA = queueOf(pageA);
    pageA.send(JSON.stringify({ kind: 'hello', token: 'token-6', viewport: { w: 800, h: 600, dpr: 1 } }));
    const ackA = await queueA.next<{ sessionId: string }>();

    const pageB = await openClient(url);
    const queueB = queueOf(pageB);
    pageB.send(JSON.stringify({ kind: 'hello', token: 'token-6', viewport: { w: 800, h: 600, dpr: 1 } }));
    const ackB = await queueB.next<{ sessionId: string }>();

    const chat = (id: string): string =>
      JSON.stringify({ kind: 'request', id, op: '__chat', args: { text: id, mode: 'mock' } });

    pageA.send(chat('a1'));
    pageA.send(chat('a2'));
    pageB.send(chat('b1'));

    // B must not wait behind A's queue: b1 answers before A's second turn.
    const b1 = await queueB.next<{ id: string; ok: boolean }>();
    expect(b1.id).toBe('b1');

    const a1 = await queueA.next<{ id: string }>();
    const a2 = await queueA.next<{ id: string }>();
    expect([a1.id, a2.id]).toEqual(['a1', 'a2']);
    expect(started[0]).toBe(ackA.sessionId);
    expect(started).toContain(ackB.sessionId);
  });
});
