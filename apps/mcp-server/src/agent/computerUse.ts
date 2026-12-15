import {
  ToolFailure,
  errorResult,
  okResult,
  toToolError,
  type Digest,
  type ToolImage,
  type ToolResult,
} from '@scenepilot/protocol';
import type { BridgePort } from '../bridge/port.js';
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
 * ScenePilot page and acts with viewport mouse/keyboard primitives. Every
 * action is forwarded over the Bridge WebSocket and executed inside the page
 * itself, so no browser plugin or remote debugging port is needed.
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
  bridge: BridgePort;
  /** Show a visible synthetic AI cursor in the page. Defaults to true. */
  showCursor?: boolean;
  logger?: (message: string) => void;
}

interface CuaBrowserPayload {
  data?: unknown;
  digest?: Digest;
  revision?: number;
  image?: ToolImage;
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
 * Passes validated computer-use actions to the browser page that owns the
 * conversation. The page performs the action (DOM events, in-page scroll,
 * canvas drag, screenshot) and returns the new screenshot plus scene digest.
 */
export class ComputerUse {
  private readonly options: ComputerUseOptions;
  private readonly logger: (message: string) => void;

  constructor(options: ComputerUseOptions) {
    this.options = options;
    this.logger = options.logger ?? ((message) => console.error(`[computer-use] ${message}`));
  }

  async execute(rawArgs: unknown, sessionId?: string): Promise<ToolResult> {
    const started = Date.now();
    try {
      const args = asRecord(rawArgs);
      const action = parseAction(args);
      const payload = this.buildPayload(action, args);

      const response = await this.options.bridge.request<CuaBrowserPayload>('__cua', payload, {
        ...(sessionId ? { sessionId } : {}),
        timeoutMs: action === 'screenshot' ? 30_000 : 20_000,
      });
      if (!response || typeof response !== 'object' || !response.digest) {
        throw new ToolFailure(
          'INTERNAL',
          'computer_use 返回缺少场景摘要',
          '请重试一次；若持续失败，检查页面是否已完成更新。',
        );
      }

      const revision =
        typeof response.revision === 'number' ? response.revision : response.digest.revision;
      this.logger(`${action} ok (${Date.now() - started}ms)`);
      return okResult(
        response.data,
        response.digest,
        { revision, durationMs: Date.now() - started },
        response.image,
      );
    } catch (error) {
      const toolError = toToolError(error);
      this.logger(`${toolError.code}: ${toolError.message}`);
      return errorResult(toolError, { revision: 0, durationMs: Date.now() - started });
    }
  }

  private buildPayload(action: ComputerAction, args: Record<string, unknown>): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      action,
      showCursor: this.options.showCursor !== false,
    };

    if (action === 'click' || action === 'double_click' || action === 'right_click' || action === 'move') {
      const point = requirePoint(args);
      payload.x = point.x;
      payload.y = point.y;
    } else if (action === 'drag') {
      const point = requirePoint(args);
      payload.x = point.x;
      payload.y = point.y;
      payload.x2 = numberArg(args.x2, 'x2', true);
      payload.y2 = numberArg(args.y2, 'y2', true);
    } else if (action === 'type') {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text) {
        throw new ToolFailure('INVALID_ARG', 'type 需要非空 text', '请提供要输入的文本。');
      }
      if (text.length > 2000) {
        throw new ToolFailure('INVALID_ARG', 'type 文本过长', '请把输入拆成多段，每次最多 2000 字符。');
      }
      payload.text = text;
      const point = optionalPoint(args);
      if (point) {
        payload.x = point.x;
        payload.y = point.y;
      }
    } else if (action === 'key') {
      const keyName = typeof args.key === 'string' ? args.key : '';
      if (!isSafeKey(keyName)) {
        throw new ToolFailure(
          'INVALID_ARG',
          `不支持的按键：${keyName || '(空)'}`,
          '只支持 Enter/Escape/Tab/Backspace/Delete/方向键和单个字符；文本输入请用 type。',
        );
      }
      payload.key = keyName === 'Space' ? ' ' : keyName;
    } else if (action === 'scroll') {
      const deltaX = numberArg(args.deltaX, 'deltaX') ?? 0;
      const deltaY = numberArg(args.deltaY, 'deltaY') ?? 0;
      if (deltaX === 0 && deltaY === 0) {
        throw new ToolFailure('INVALID_ARG', 'scroll 需要非零 deltaX 或 deltaY', '请提供滚动量。');
      }
      payload.deltaX = deltaX;
      payload.deltaY = deltaY;
      payload.repeat = Math.min(20, Math.max(1, Math.trunc(numberArg(args.repeat, 'repeat') ?? 1)));
      const point = optionalPoint(args);
      if (point) {
        payload.x = point.x;
        payload.y = point.y;
      }
    } else if (action === 'wait') {
      payload.ms = Math.min(5000, Math.max(50, numberArg(args.ms, 'ms') ?? 300));
    }

    return payload;
  }
}
