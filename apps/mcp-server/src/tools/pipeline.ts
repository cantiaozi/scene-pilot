import {
  CAPTURE_SIZES,
  ToolFailure,
  errorResult,
  estimateTokens,
  formatIssues,
  getToolDefinition,
  isToolName,
  isWriteTool,
  okResult,
  toToolError,
  toolResultToText,
  validateArgs,
  type Digest,
  type SceneState,
  type ToolImage,
  type ToolName,
  type ToolResult,
} from '@scenepilot/protocol';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BridgePort } from '../bridge/port.js';
import type { TraceRecorder } from '../trace/recorder.js';

type Logger = (message: string) => void;

export interface ToolExecutionContext {
  /**
   * Browser session that owns this call. Omitted in MCP (stdio) mode, where a
   * single page is expected; the bridge then routes to the only connection.
   */
  sessionId?: string;
  /** Trace sink for the calling agent task; safe under concurrent sessions. */
  recorder?: TraceRecorder | null;
}

export interface ToolRuntimeOptions {
  bridge: BridgePort;
  reportsDir: string;
  logger?: Logger;
  recorder?: TraceRecorder | null;
  webUrl?: string;
}

interface SnapshotPayload {
  state: SceneState;
  digest: Digest;
}

interface BrowserPayload {
  data?: unknown;
  digest?: Digest;
  revision?: number;
  image?: ToolImage;
  width?: number;
  height?: number;
  views?: string[] | null;
}

/**
 * The 7-step pipeline from ARCHITECTURE §8.2:
 * validate -> preflight -> snapshot -> execute -> frame sync -> evidence -> envelope.
 * All calls are serialized: the browser applies commands strictly in order.
 */
export class ToolRuntime {
  private readonly bridge: BridgePort;
  private readonly reportsDir: string;
  private readonly logger: Logger;
  private readonly webUrl: string;
  private recorder: TraceRecorder | null;
  private cache = new Map<string, ToolResult>();
  /** One serialization queue per browser session so pages never block each other. */
  private chains = new Map<string, Promise<void>>();
  /**
   * Trace sink bound to the async call chain of a single tool call. A shared
   * `recorder` field would be clobbered when two pages run tasks at once.
   */
  private readonly traceScope = new AsyncLocalStorage<TraceRecorder>();

  constructor(options: ToolRuntimeOptions) {
    this.bridge = options.bridge;
    this.reportsDir = options.reportsDir;
    this.logger = options.logger ?? ((message) => console.error(`[tools] ${message}`));
    this.recorder = options.recorder ?? null;
    this.webUrl = options.webUrl ?? 'http://localhost:5173';
  }

  setRecorder(recorder: TraceRecorder | null): void {
    this.recorder = recorder;
  }

  async execute(
    name: string,
    rawArgs: unknown,
    context: ToolExecutionContext = {},
  ): Promise<ToolResult> {
    const key = context.sessionId ?? '';
    const previous = this.chains.get(key) ?? Promise.resolve();
    const recorder = context.recorder ?? this.recorder;
    const task = previous.then(() =>
      recorder
        ? this.traceScope.run(recorder, () => this.executeNow(name, rawArgs, context.sessionId))
        : this.executeNow(name, rawArgs, context.sessionId),
    );
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return task;
  }

  private async executeNow(
    name: string,
    rawArgs: unknown,
    sessionId?: string,
  ): Promise<ToolResult> {
    const route = sessionId ? { sessionId } : {};
    const started = Date.now();
    if (!isToolName(name)) {
      const error = {
        code: 'NOT_FOUND' as const,
        message: `未知工具 ${name}`,
        hint: '请只调用已注册的 12 个工具，先用 scene_describe 获取状态。',
      };
      return errorResult(error, { revision: 0, durationMs: 0 });
    }
    const toolName: ToolName = name;
    const definition = getToolDefinition(toolName);
    if (!definition) {
      return errorResult(
        { code: 'NOT_FOUND', message: `未知工具 ${name}`, hint: '工具未注册。' },
        { revision: 0, durationMs: 0 },
      );
    }

    const validation = validateArgs(definition.input, rawArgs ?? {});
    if (!validation.ok) {
      const message = formatIssues(validation.issues);
      this.logger(`invalid args for ${name}: ${message}`);
      return errorResult(
        {
          code: 'INVALID_ARG',
          message: `参数校验失败：${message}`,
          hint: '请修正参数后重试；字段名 / id 必须先通过 scene_describe 或 field_list 获取。',
        },
        { revision: 0, durationMs: Date.now() - started },
      );
    }
    const args = validation.value;

    const requestId = typeof args.requestId === 'string' ? args.requestId : null;
    if (requestId) {
      const cached = this.cache.get(this.cacheKey(sessionId, name, requestId));
      if (cached) {
        this.trace({
          ev: 'tool',
          name,
          args,
          durationMs: 0,
          ok: cached.ok,
          revision: cached.meta.revision,
          tokens: cached.meta.tokensEstimate,
          cached: true,
        });
        return cached;
      }
    }

    if (!this.bridge.isConnected()) {
      const result = errorResult(
        {
          code: 'BRIDGE_UNAVAILABLE',
          message: '浏览器尚未连接到 Bridge',
          hint: `请先在浏览器打开 ${this.webUrl}/?token=<token>，再重试。工具不会挂起等待。`,
        },
        { revision: 0, durationMs: Date.now() - started },
      );
      this.trace({
        ev: 'tool',
        name,
        args,
        durationMs: result.meta.durationMs,
        ok: false,
        error: result.error,
      });
      return result;
    }

    const write = isWriteTool(toolName);
    let snapshot: SnapshotPayload | null = null;
    if (write) {
      try {
        snapshot = await this.bridge.request<SnapshotPayload>('__snapshot', {}, {
          timeoutMs: 3000,
          ...route,
        });
      } catch (error) {
        this.logger(`snapshot failed before ${name}: ${String(error)}`);
      }
    }

    let output: { data: unknown; digest: Digest; revision: number; image?: ToolImage };
    try {
      if (toolName === 'report_compose') {
        const report = await this.composeReport(args, sessionId);
        output = {
          data: report.data,
          digest: report.digest,
          revision: report.revision,
          ...(report.image ? { image: report.image } : {}),
        };
      } else {
        const payload = await this.bridge.request<BrowserPayload>(name, args, {
          timeoutMs: toolName === 'view_capture' ? 25_000 : 15_000,
          ...route,
        });
        if (!payload || typeof payload !== 'object') {
          throw new ToolFailure('INTERNAL', `${name} 返回空 payload`, '请重试一次。');
        }
        output = {
          data: payload.data,
          digest: payload.digest ?? (snapshot?.digest as Digest),
          revision: payload.revision ?? snapshot?.state.revision ?? 0,
        };
        if (payload.image) output.image = payload.image;
      }

      let image = output.image;
      if (write && !image) {
        try {
          const capture = await this.bridge.request<{ image?: ToolImage }>(
            '__capture',
            { size: 'check' },
            { timeoutMs: 10_000, ...route },
          );
          if (capture?.image) image = capture.image;
        } catch (error) {
          this.logger(`evidence capture failed after ${name}: ${String(error)}`);
        }
      }

      const result = okResult(
        output.data,
        output.digest,
        {
          revision: output.revision,
          durationMs: Date.now() - started,
        },
        image,
      );
      this.remember(sessionId, requestId, name, result);
      this.trace({
        ev: 'tool',
        name,
        args,
        durationMs: result.meta.durationMs,
        ok: true,
        revision: result.meta.revision,
        tokens: result.meta.tokensEstimate,
      });
      return result;
    } catch (error) {
      const toolError = toToolError(error);
      this.logger(`${name} failed: ${toolError.code} ${toolError.message}`);
      if (write && snapshot) {
        await this.rollbackIfChanged(snapshot, sessionId);
      }
      const result = errorResult(
        toolError,
        { revision: snapshot?.state.revision ?? 0, durationMs: Date.now() - started },
        snapshot?.digest,
      );
      this.trace({
        ev: 'tool',
        name,
        args,
        durationMs: result.meta.durationMs,
        ok: false,
        revision: result.meta.revision,
        error: toolError,
      });
      return result;
    }
  }

  private async rollbackIfChanged(snapshot: SnapshotPayload, sessionId?: string): Promise<void> {
    const route = sessionId ? { sessionId } : {};
    try {
      const current = await this.bridge.request<SnapshotPayload>('__snapshot', {}, {
        timeoutMs: 3000,
        ...route,
      });
      if (current.state.revision <= snapshot.state.revision) return;
      this.logger(`rolling back scene from r${current.state.revision} to r${snapshot.state.revision}`);
      await this.bridge.request('__restore', { state: snapshot.state }, { timeoutMs: 5000, ...route });
    } catch (error) {
      this.logger(`rollback failed: ${String(error)}`);
    }
  }

  /** Idempotency cache is keyed per session so two pages never share results. */
  private cacheKey(sessionId: string | undefined, name: string, requestId: string): string {
    return `${sessionId ?? '-'}:${name}:${requestId}`;
  }

  private remember(
    sessionId: string | undefined,
    requestId: string | null,
    name: string,
    result: ToolResult,
  ): void {
    if (!requestId) return;
    this.cache.set(this.cacheKey(sessionId, name, requestId), result);
    while (this.cache.size > 32) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cache.delete(oldest);
    }
  }

  private trace(event: Parameters<TraceRecorder['record']>[0]): void {
    try {
      (this.traceScope.getStore() ?? this.recorder)?.record(event);
    } catch (error) {
      this.logger(`trace write failed: ${String(error)}`);
    }
  }

  /**
   * report_compose is a compound tool: it captures the requested views and
   * assembles a single-page HTML report with title / images / probe table.
   */
  private async composeReport(args: Record<string, unknown>, sessionId?: string): Promise<{
    data: unknown;
    digest: Digest;
    revision: number;
    image?: ToolImage;
  }> {
    const route = sessionId ? { sessionId } : {};
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'ScenePilot 后处理报告';
    const views = Array.isArray(args.views) ? (args.views as string[]) : ['front', 'top', 'left'];
    const includeProbes = args.includeProbes !== false;

    const snapshot = await this.bridge.request<SnapshotPayload>('__snapshot', {}, {
      timeoutMs: 5000,
      ...route,
    });
    const state = snapshot.state;

    const capture = await this.bridge.request<BrowserPayload>(
      'view_capture',
      { views, width: 1600, height: 1200 },
      { timeoutMs: 30_000, ...route },
    );
    const image = capture.image;
    if (!image) throw new ToolFailure('INTERNAL', '报告截图失败', '请重试或减少视图数量。');

    const probeRows = state.probes
      .map(
        (probe) =>
          `<tr><td>${probe.id}</td><td>${probe.entityId}</td><td>${probe.field}</td><td class="num">${probe.value.toFixed(
            4,
          )}</td><td>${probe.world.map((v) => v.toFixed(3)).join(', ')}</td></tr>`,
      )
      .join('');

    const field = state.display.field;
    const fieldLine = field
      ? `${field.name} · ${field.colormap} · [${field.range[0]}, ${field.range[1]}]`
      : '未显示场';
    const sliceLine = state.display.slice?.enabled
      ? `${state.display.slice.axis}=${state.display.slice.position}`
      : '未启用剖切';

    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 40px; background: #f4f5f7; color: #232530; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; }
  .page { max-width: 1120px; margin: 0 auto; padding: 32px 36px 28px; background: #ffffff; border: 1px solid #e0e2e7; border-radius: 12px; }
  h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: .3px; }
  .sub { color: #5b5f70; font-size: 12px; margin-bottom: 22px; }
  .meta { display: flex; gap: 18px; flex-wrap: wrap; color: #5b5f70; font-size: 12px; border-top: 1px solid #e0e2e7; border-bottom: 1px solid #e0e2e7; padding: 12px 0; margin-bottom: 22px; }
  .meta b { color: #1f2430; font-weight: 600; }
  img { width: 100%; border-radius: 10px; border: 1px solid #e0e2e7; background: #f3f5f5; }
  h2 { font-size: 15px; margin: 26px 0 10px; color: #00643c; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eceef1; }
  th { color: #777c8d; font-weight: 500; text-transform: uppercase; font-size: 10px; letter-spacing: .6px; }
  td { color: #2b2f3a; font-family: Consolas, monospace; }
  td.num { color: #c2410c; }
  .empty { color: #777c8d; font-size: 12px; padding: 10px 0; }
  footer { margin-top: 28px; color: #8a8f9c; font-size: 10px; }
</style>
</head>
<body>
  <div class="page">
  <h1>${escapeHtml(title)}</h1>
  <div class="sub">ScenePilot · 自然语言 3D 后处理报告 · ${new Date().toLocaleString('zh-CN')}</div>
  <div class="meta">
    <span>模型 <b>${escapeHtml(state.model.name)}</b></span>
    <span>实体 <b>${Object.keys(state.entities).length}</b></span>
    <span>三角面 <b>${state.model.triangleCount.toLocaleString('en-US')}</b></span>
    <span>字段 <b>${escapeHtml(fieldLine)}</b></span>
    <span>剖切 <b>${escapeHtml(sliceLine)}</b></span>
    <span>修订 <b>r${state.revision}</b></span>
  </div>
  <img src="data:image/png;base64,${image.data}" alt="多视图合成" />
  <h2>探针数据</h2>
  ${
    includeProbes && probeRows
      ? `<table><thead><tr><th>探针</th><th>实体</th><th>字段</th><th>数值</th><th>世界坐标 (m)</th></tr></thead><tbody>${probeRows}</tbody></table>`
      : '<div class="empty">本次报告没有探针数据。</div>'
  }
  <footer>Generated by ScenePilot v0.2 · 所有数据为程序化合成 / 公开格式</footer>
  </div>
</body>
</html>`;

    const timestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const baseName = `report-${timestamp}`;
    const pngPath = `${this.reportsDir}/${baseName}.png`;
    const htmlPath = `${this.reportsDir}/${baseName}.html`;

    try {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(pngPath, Buffer.from(image.data, 'base64'));
      writeFileSync(htmlPath, html, 'utf8');
    } catch (error) {
      this.logger(`report file write failed: ${String(error)}`);
    }

    const data = {
      title,
      views,
      htmlPath,
      pngPath,
      probeCount: state.probes.length,
      htmlBytes: Buffer.byteLength(html),
    };
    return {
      data,
      digest: snapshot.digest,
      revision: state.revision,
      image,
    };
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Utility shared by MCP transport and agent loop: compact JSON text plus size estimate. */
export function toText(result: ToolResult): string {
  return toolResultToText(result);
}

export function estimateResultTokens(result: ToolResult): number {
  return result.meta.tokensEstimate || estimateTokens(result);
}

export { CAPTURE_SIZES };
