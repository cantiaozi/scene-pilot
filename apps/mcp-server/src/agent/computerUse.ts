import {
  ToolFailure,
  errorResult,
  okResult,
  toDigest,
  toToolError,
  type SceneState,
  type ToolImage,
  type ToolResult,
} from '@scenepilot/protocol';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core';
import type { ChatToolSpec } from './types.js';

export const COMPUTER_USE_TOOL_NAME = 'computer_use';

const ACTIONS = [
  'screenshot',
  'click',
  'double_click',
  'right_click',
  'move',
  'type',
  'key',
  'scroll',
  'drag',
  'wait',
] as const;

type ComputerAction = (typeof ACTIONS)[number];

const ACTIONS_DESCRIPTION =
  'screenshot=截取当前页面; click/double_click/right_click=按坐标点击; move=移动鼠标; type=向当前焦点或先点击坐标处输入文本; key=按单个按键; scroll=滚轮; drag=从(x,y)拖到(x2,y2); wait=等待页面更新';

/**
 * Browser-scoped computer-use tools: the model sees a screenshot of the real
 * ScenePilot page and acts with viewport mouse/keyboard primitives through CDP.
 * Coordinates are always in pixels of the most recent screenshot (top-left).
 */
export const COMPUTER_USE_TOOL: ChatToolSpec = {
  name: COMPUTER_USE_TOOL_NAME,
  description:
    '浏览器级 computer-use：对当前 ScenePilot 页面截图，并用鼠标/键盘/滚动/拖拽操作真实界面。首次使用必须先 action=screenshot；后续动作的 x/y 使用最近一张截图的像素坐标（截图可能是设备像素，以返回 image 宽高为准）。每个动作后都会返回新截图和场景摘要。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [...ACTIONS],
        description: ACTIONS_DESCRIPTION,
      },
      x: {
        type: 'number',
        description: '最近一张截图的 x 像素（左上角为 0）；click/move/drag/type/scroll 使用',
      },
      y: {
        type: 'number',
        description: '最近一张截图的 y 像素（左上角为 0）；click/move/drag/type/scroll 使用',
      },
      x2: { type: 'number', description: 'drag 的终点 x 像素' },
      y2: { type: 'number', description: 'drag 的终点 y 像素' },
      text: { type: 'string', description: 'type 要输入的文本，最多 2000 字符' },
      key: {
        type: 'string',
        description: 'key 的按键名，例如 Enter、Escape、Tab、Backspace、ArrowDown、a',
      },
      deltaX: { type: 'number', description: 'scroll 的横向滚动量（像素）' },
      deltaY: { type: 'number', description: 'scroll 的纵向滚动量（像素，正数向下）；大幅缩放可直接给 3000–5000' },
      repeat: { type: 'number', description: 'scroll 重复次数，1–20；与 deltaY 一起用于一次动作内连续滚轮' },
      ms: { type: 'number', description: 'wait 毫秒数，50–5000；默认 300' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

export interface ComputerUseOptions {
  cdpUrl: string;
  /** Show a visible synthetic AI cursor in the page. Defaults to true. */
  showCursor?: boolean;
  logger?: (message: string) => void;
}

interface FrameSize {
  width: number;
  height: number;
}

interface ViewportSize extends FrameSize {
  dpr: number;
}

const ALLOWED_KEYS = new Set([
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
]);

export function pngSize(buffer: Buffer): FrameSize {
  const signature = buffer.subarray(0, 8).toString('hex');
  if (signature !== '89504e470d0a1a0a' || buffer.length < 24) {
    throw new ToolFailure('INTERNAL', '截图不是有效的 PNG', '请重试一次。');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function numberArg(value: unknown, name: string, required = false): number | undefined {
  if (value === undefined || value === null) {
    if (required) throw new ToolFailure('INVALID_ARG', `缺少参数 ${name}`, '请提供数字坐标。');
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolFailure('INVALID_ARG', `${name} 必须是有限数字`, '请使用最近一张截图里的像素坐标。');
  }
  return value;
}

function parseAction(args: Record<string, unknown>): ComputerAction {
  const action = args.action;
  if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) {
    throw new ToolFailure(
      'INVALID_ARG',
      `未知 computer_use action：${String(action)}`,
      `可用动作：${ACTIONS.join('、')}`,
    );
  }
  return action as ComputerAction;
}

function requirePoint(args: Record<string, unknown>): { x: number; y: number } {
  return {
    x: numberArg(args.x, 'x', true) as number,
    y: numberArg(args.y, 'y', true) as number,
  };
}

function optionalPoint(args: Record<string, unknown>): { x: number; y: number } | null {
  const hasX = args.x !== undefined && args.x !== null;
  const hasY = args.y !== undefined && args.y !== null;
  if (!hasX && !hasY) return null;
  if (!hasX || !hasY) {
    throw new ToolFailure('INVALID_ARG', 'x 和 y 必须同时提供', '请提供完整坐标。');
  }
  return requirePoint(args);
}

function isSafeKey(key: string): boolean {
  if (key.length === 1) return /^[\x20-\x7e]$/.test(key);
  return ALLOWED_KEYS.has(key);
}

/**
 * Owns a Playwright CDP connection to the visible Chrome that `pnpm dev`
 * launches with `--remote-debugging-port`. The browser is never closed by this
 * class: closing it would close the user's window and their Bridge session.
 */
export class ComputerUse {
  private readonly options: ComputerUseOptions;
  private readonly logger: (message: string) => void;
  private browser: Browser | null = null;
  private connecting: Promise<Browser> | null = null;
  private readonly frames = new Map<string, FrameSize>();
  private readonly cdpSessions = new WeakMap<Page, CDPSession>();

  constructor(options: ComputerUseOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[computer-use] ${message}`));
  }

  async execute(rawArgs: unknown, sessionId?: string): Promise<ToolResult> {
    const started = Date.now();
    try {
      const args = asRecord(rawArgs);
      const action = parseAction(args);
      const page = await this.findPage(sessionId);
      const key = sessionId ?? '';

      await page.bringToFront().catch(() => undefined);
      if (action !== 'screenshot') {
        await this.perform(page, key, action, args);
      }
      await this.settle(page);

      const snapshot = await this.snapshot(page);
      this.frames.set(key, snapshot.frame);
      const state = await this.readState(page);
      const digest = toDigest(state);
      const x = numberArg(args.x, 'x');
      const y = numberArg(args.y, 'y');
      const data = {
        action,
        screenshot: snapshot.frame,
        viewport: snapshot.viewport,
        coordinates: x !== undefined || y !== undefined ? { x, y } : undefined,
        note: 'x/y 使用该截图像素坐标（宽高以 screenshot 为准，可能是设备像素）；工具会自动换算到页面 CSS 坐标。',
      };
      this.logger(`${action} on ${snapshot.frame.width}x${snapshot.frame.height} (${Date.now() - started}ms)`);
      return okResult(data, digest, { revision: digest.revision, durationMs: Date.now() - started }, snapshot.image);
    } catch (error) {
      if (this.browser && !this.browser.isConnected()) this.browser = null;
      const toolError = toToolError(error);
      this.logger(`${toolError.code}: ${toolError.message}`);
      return errorResult(toolError, { revision: 0, durationMs: Date.now() - started });
    }
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    this.browser = null;
    if (!this.connecting) {
      this.connecting = chromium
        .connectOverCDP(this.options.cdpUrl, { timeout: 5000 })
        .then((browser) => {
          this.browser = browser;
          browser.once('disconnected', () => {
            if (this.browser === browser) this.browser = null;
          });
          return browser;
        })
        .catch((error: unknown) => {
          throw new ToolFailure(
            'BRIDGE_UNAVAILABLE',
            `无法连接浏览器远程调试端口：${this.options.cdpUrl}`,
            '请使用 pnpm dev 打开的专用可控 Chrome 窗口，而不是普通 Chrome 标签页；如果该窗口被关闭，运行 pnpm cua:browser 重新打开，或设置 SCENEPILOT_CDP_URL 指向已有 CDP 浏览器。',
            error instanceof Error ? error.message : String(error),
          );
        })
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  private async findPage(sessionId?: string): Promise<Page> {
    const browser = await this.getBrowser();
    const pages = browser.contexts().flatMap((context) => context.pages());
    let fallback: Page | null = null;
    for (const page of pages) {
      if (page.isClosed()) continue;
      let sid: string | null = null;
      try {
        sid = await page.evaluate(() => {
          const scope = globalThis as unknown as {
            __scenepilot?: {
              bridge?: { getHello?: () => { sessionId?: string } | null } | null;
            };
          };
          return scope.__scenepilot?.bridge?.getHello?.()?.sessionId ?? null;
        });
      } catch {
        continue;
      }
      if (!sid) continue;
      if (!sessionId) return page;
      if (sid === sessionId) return page;
      if (!fallback) fallback = page;
    }
    if (!sessionId && fallback) return fallback;
    throw new ToolFailure(
      'NOT_FOUND',
      sessionId ? `未找到会话 ${sessionId.slice(0, 8)} 对应的 ScenePilot 页面` : '未找到 ScenePilot 页面',
      'computer_use 只能操作 CDP 浏览器里的 ScenePilot 页面。请确认对话发生在 pnpm dev 打开的专用窗口（普通 Chrome 标签页没有 CDP 端点）；如果专用窗口被关闭可运行 pnpm cua:browser 重新打开，或设置 SCENEPILOT_CDP_URL 指向自己启动的调试浏览器。',
    );
  }

  private async viewport(page: Page): Promise<ViewportSize> {
    return page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    }));
  }

  private async snapshot(page: Page): Promise<{ frame: FrameSize; viewport: ViewportSize; image: ToolImage }> {
    const viewport = await this.viewport(page);
    // Use raw CDP capture instead of page.screenshot(). Playwright's screenshot
    // wrapper visibly changes the composited page for ~250ms on Chromium;
    // Page.captureScreenshot directly does not (verified with CDP screencast).
    const cdp = await this.getCdpSession(page);
    let captured: { data: string };
    try {
      captured = (await cdp.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
      })) as { data: string };
    } catch (error) {
      // A cached session can be detached when the page/window is replaced.
      this.cdpSessions.delete(page);
      throw error;
    }
    const buffer = Buffer.from(captured.data, 'base64');
    const frame = pngSize(buffer);
    return {
      frame,
      viewport,
      image: {
        mimeType: 'image/png',
        data: captured.data,
        width: frame.width,
        height: frame.height,
      },
    };
  }

  private async getCdpSession(page: Page): Promise<CDPSession> {
    let session = this.cdpSessions.get(page);
    if (!session) {
      session = await page.context().newCDPSession(page);
      this.cdpSessions.set(page, session);
    }
    return session;
  }

  private async readState(page: Page): Promise<SceneState> {
    return page.evaluate(() => {
      const scope = globalThis as unknown as {
        __scenepilot?: { state?: () => SceneState };
      };
      const state = scope.__scenepilot?.state?.();
      if (!state) throw new Error('ScenePilot state unavailable');
      return state;
    });
  }

  private async settle(page: Page): Promise<void> {
    await page.waitForTimeout(180);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
  }

  private mapPoint(frame: FrameSize, viewport: ViewportSize, x: number, y: number): { x: number; y: number } {
    if (x < 0 || y < 0 || x > frame.width || y > frame.height) {
      throw new ToolFailure(
        'INVALID_ARG',
        `坐标 (${x}, ${y}) 超出最近一张截图范围 ${frame.width}×${frame.height}`,
        '请使用最新截图中的像素坐标，左上角为 (0,0)。',
      );
    }
    return {
      x: (x / frame.width) * viewport.width,
      y: (y / frame.height) * viewport.height,
    };
  }

  private pointFor(
    key: string,
    viewport: ViewportSize,
    x: number,
    y: number,
  ): { x: number; y: number } {
    const frame = this.frames.get(key);
    if (!frame) {
      throw new ToolFailure(
        'PRECONDITION',
        '还没有截图，无法按坐标操作',
        '先调用 computer_use({action:"screenshot"})，再根据截图坐标点击或输入。',
      );
    }
    return this.mapPoint(frame, viewport, x, y);
  }

  private async perform(
    page: Page,
    key: string,
    action: ComputerAction,
    args: Record<string, unknown>,
  ): Promise<void> {
    const viewport = await this.viewport(page);
    const frame = this.frames.get(key);

    if (action === 'click' || action === 'double_click' || action === 'right_click') {
      const point = requirePoint(args);
      const mapped = this.pointFor(key, viewport, point.x, point.y);
      await this.showCursor(page, mapped, 'click');
      await page.mouse.click(mapped.x, mapped.y, {
        button: action === 'right_click' ? 'right' : 'left',
        clickCount: action === 'double_click' ? 2 : 1,
      });
      return;
    }

    if (action === 'move') {
      const point = requirePoint(args);
      const mapped = this.pointFor(key, viewport, point.x, point.y);
      await this.showCursor(page, mapped, 'move');
      await page.mouse.move(mapped.x, mapped.y);
      return;
    }

    if (action === 'drag') {
      if (!frame) {
        throw new ToolFailure(
          'PRECONDITION',
          '还没有截图，无法拖拽',
          '先调用 computer_use({action:"screenshot"})。',
        );
      }
      const from = requirePoint(args);
      const x2 = numberArg(args.x2, 'x2', true) as number;
      const y2 = numberArg(args.y2, 'y2', true) as number;
      const start = this.pointFor(key, viewport, from.x, from.y);
      const end = this.pointFor(key, viewport, x2, y2);
      await this.showCursor(page, start, 'move');
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 12 });
      await page.mouse.up();
      await this.showCursor(page, end, 'move');
      return;
    }

    if (action === 'type') {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text) {
        throw new ToolFailure('INVALID_ARG', 'type 需要非空 text', '请提供要输入的文本。');
      }
      if (text.length > 2000) {
        throw new ToolFailure('INVALID_ARG', 'type 文本过长', '请把输入拆成多段，每次最多 2000 字符。');
      }
      const point = optionalPoint(args);
      if (point) {
        const mapped = this.pointFor(key, viewport, point.x, point.y);
        await this.showCursor(page, mapped, 'click');
        await page.mouse.click(mapped.x, mapped.y);
        await page.waitForTimeout(80);
      }
      await page.keyboard.type(text, { delay: 12 });
      return;
    }

    if (action === 'key') {
      const keyName = typeof args.key === 'string' ? args.key : '';
      if (!isSafeKey(keyName)) {
        throw new ToolFailure(
          'INVALID_ARG',
          `不支持的按键：${keyName || '(空)'}`,
          '只支持 Enter/Escape/Tab/Backspace/Delete/方向键和单个字符；文本输入请用 type。',
        );
      }
      await page.keyboard.press(keyName === 'Space' ? ' ' : keyName);
      return;
    }

    if (action === 'scroll') {
      const deltaX = numberArg(args.deltaX, 'deltaX') ?? 0;
      const deltaY = numberArg(args.deltaY, 'deltaY') ?? 0;
      if (deltaX === 0 && deltaY === 0) {
        throw new ToolFailure('INVALID_ARG', 'scroll 需要非零 deltaX 或 deltaY', '请提供滚动量。');
      }
      const point = optionalPoint(args);
      if (point) {
        const mapped = this.pointFor(key, viewport, point.x, point.y);
        await this.showCursor(page, mapped, 'move');
        await page.mouse.move(mapped.x, mapped.y);
      }
      const repeat = Math.min(20, Math.max(1, Math.trunc(numberArg(args.repeat, 'repeat') ?? 1)));
      for (let i = 0; i < repeat; i += 1) {
        await page.mouse.wheel(deltaX, deltaY);
      }
      return;
    }

    if (action === 'wait') {
      const ms = Math.min(5000, Math.max(50, numberArg(args.ms, 'ms') ?? 300));
      await page.waitForTimeout(ms);
      return;
    }

    throw new ToolFailure('INVALID_ARG', `未知 computer_use action：${action}`, '请使用 screenshot/click 等已列出的动作。');
  }

  /**
   * Playwright/CDP mouse events do not move the OS cursor. Draw a small
   * synthetic AI cursor in the controlled page so humans watching the browser
   * can see where actions land (and click ripples). It is cosmetic and never
   * affects the actual input dispatch.
   */
  private async showCursor(
    page: Page,
    point: { x: number; y: number },
    kind: 'move' | 'click' = 'move',
  ): Promise<void> {
    if (this.options.showCursor === false) return;
    try {
      await page.evaluate(
        ({ x, y, kind: cursorKind }) => {
          const id = '__scenepilot_cua_cursor';
          type TimedCursor = HTMLDivElement & { __scenepilotCuaTimer?: number };
          let el = document.getElementById(id) as TimedCursor | null;
          if (!el) {
            el = document.createElement('div') as TimedCursor;
            el.id = id;
            el.setAttribute('aria-hidden', 'true');
            el.setAttribute('data-cua-cursor', 'true');
            el.style.cssText = [
              'position:fixed',
              'left:0',
              'top:0',
              'width:24px',
              'height:28px',
              'pointer-events:none',
              'z-index:2147483647',
              'opacity:0',
              'transition:opacity 160ms ease',
              'will-change:transform,opacity',
              'filter:drop-shadow(0 2px 3px rgba(15,23,42,.45)) drop-shadow(0 0 5px rgba(34,211,238,.75))',
            ].join(';');
            el.innerHTML = `
              <svg width="24" height="28" viewBox="0 0 24 28" style="display:block">
                <path d="M4 2 L4 20 L9.4 15.4 L13.4 23.2 L16.2 21.8 L12.2 14 L19.6 13.4 Z"
                  fill="#f8fafc" stroke="#0f172a" stroke-width="1.6" stroke-linejoin="round"/>
              </svg>
              <div data-cua-ring="true" style="position:absolute;left:4px;top:2px;width:10px;height:10px;margin:-5px;border:2px solid rgba(34,211,238,.95);border-radius:50%;pointer-events:none"></div>`;
            document.documentElement.appendChild(el);
            el.style.transform = `translate(${x - 4}px, ${y - 2}px)`;
            const created = el;
            requestAnimationFrame(() => {
              created.style.transition = 'opacity 160ms ease, transform 95ms cubic-bezier(.2,.7,.2,1)';
              created.style.opacity = '1';
            });
          } else {
            el.style.opacity = '1';
            el.style.transform = `translate(${x - 4}px, ${y - 2}px)`;
          }
          if (cursorKind === 'click') {
            const ring = el.querySelector('[data-cua-ring="true"]') as HTMLElement | null;
            ring?.animate(
              [
                { transform: 'scale(.35)', opacity: 0.95 },
                { transform: 'scale(2.7)', opacity: 0 },
              ],
              { duration: 420, easing: 'ease-out' },
            );
          }
          if (el.__scenepilotCuaTimer) window.clearTimeout(el.__scenepilotCuaTimer);
          el.__scenepilotCuaTimer = window.setTimeout(() => {
            const current = document.getElementById(id) as TimedCursor | null;
            if (current) current.style.opacity = '0';
          }, 8000);
        },
        { x: point.x, y: point.y, kind },
      );
    } catch {
      // Cursor overlay is cosmetic; never fail the actual CUA action because of it.
    }
  }
}
