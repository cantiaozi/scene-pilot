import {
  ToolFailure,
  toDigest,
  type SceneState,
  type ToolImage,
} from '@scenepilot/protocol';
import { nextFrames, type Viewer } from '@scenepilot/viewer';
import html2canvas from 'html2canvas';
import type { SceneStore } from '../store/sceneStore.js';
import { mapFramePoint, type FrameSize, type ViewportSize } from './cuaGeometry.js';

type Args = Record<string, unknown>;

export interface ComputerOpContext {
  viewer: Viewer;
  store: SceneStore;
}

interface CuaResult {
  data: unknown;
  digest: ReturnType<typeof toDigest>;
  revision: number;
  image?: ToolImage;
}

interface PointerButtonState {
  button: number;
  buttons: number;
}

const POINTER_ID = 1;
const SETTLE_MS = 180;
const DRAG_STEPS = 12;

function asRecord(value: unknown): Args {
  return typeof value === 'object' && value !== null ? (value as Args) : {};
}

function numberArg(args: Args, name: string): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ToolFailure('INVALID_ARG', `${name} 必须是有限数字`, '请使用最近一张截图里的像素坐标。');
  }
  return value;
}

function hasPoint(args: Args): boolean {
  return args.x !== undefined && args.y !== undefined;
}

function requirePoint(args: Args): { x: number; y: number } {
  const x = numberArg(args, 'x');
  const y = numberArg(args, 'y');
  if (x === undefined || y === undefined) {
    throw new ToolFailure('INVALID_ARG', '缺少坐标 x / y', '请提供最近一张截图里的像素坐标。');
  }
  return { x, y };
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  state: PointerButtonState,
): void {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button: state.button,
      buttons: state.buttons,
      pointerId: POINTER_ID,
      pointerType: 'mouse',
      isPrimary: true,
    }),
  );
}

function dispatchMouse(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  state: PointerButtonState,
  detail = 0,
): void {
  target.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button: state.button,
      buttons: state.buttons,
      detail,
    }),
  );
}

/**
 * Synthetic pointer events are not "active pointers", so `setPointerCapture`
 * would throw inside handlers such as three's OrbitControls. Ignoring capture
 * for the duration of one synthetic action keeps drag/rotate working.
 */
function withPointerCaptureTolerance(run: () => void): void {
  const proto = Element.prototype;
  const originalSet = proto.setPointerCapture;
  const originalRelease = proto.releasePointerCapture;
  proto.setPointerCapture = function captureNoop() {};
  proto.releasePointerCapture = function releaseNoop() {};
  try {
    run();
  } finally {
    proto.setPointerCapture = originalSet;
    proto.releasePointerCapture = originalRelease;
  }
}

function hitTest(x: number, y: number): Element {
  const maxX = Math.max(0, window.innerWidth - 1);
  const maxY = Math.max(0, window.innerHeight - 1);
  const clampedX = Math.min(Math.max(x, 0), maxX);
  const clampedY = Math.min(Math.max(y, 0), maxY);
  return document.elementFromPoint(clampedX, clampedY) ?? document.documentElement;
}

function isEditable(el: Element | null): el is HTMLElement {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  );
}

function findScrollable(start: Element | null): HTMLElement | null {
  let node: Element | null = start;
  while (node) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      const canY =
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        node.scrollHeight > node.clientHeight + 1;
      const canX =
        (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
        node.scrollWidth > node.clientWidth + 1;
      if (canY || canX) return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Computer-use actions executed inside the ScenePilot page and driven by the
 * server over the Bridge WebSocket. No browser extension or remote debugging
 * port is involved: the page operates its own DOM, canvas and screenshot.
 */
export function createComputerOps(context: ComputerOpContext) {
  const { viewer, store } = context;
  let lastFrame: FrameSize | null = null;
  let lastViewport: ViewportSize | null = null;

  function showCursor(point: { x: number; y: number }, kind: 'move' | 'click', visible: boolean): void {
    if (!visible) return;
    try {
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
        document.body.appendChild(el);
        el.style.transform = `translate(${point.x - 4}px, ${point.y - 2}px)`;
        const created = el;
        requestAnimationFrame(() => {
          created.style.transition = 'opacity 160ms ease, transform 95ms cubic-bezier(.2,.7,.2,1)';
          created.style.opacity = '1';
        });
      } else {
        el.style.opacity = '1';
        el.style.transform = `translate(${point.x - 4}px, ${point.y - 2}px)`;
      }
      if (kind === 'click') {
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
    } catch {
      // Cursor overlay is cosmetic; never fail the action because of it.
    }
  }

  function requireFrame(): { frame: FrameSize; viewport: ViewportSize } {
    if (!lastFrame || !lastViewport) {
      throw new ToolFailure(
        'PRECONDITION',
        '还没有截图，无法按坐标操作',
        '先调用 computer_use({action:"screenshot"})，再根据截图坐标点击或输入。',
      );
    }
    return { frame: lastFrame, viewport: lastViewport };
  }

  function toViewportPoint(args: Args): { x: number; y: number } {
    const { frame, viewport } = requireFrame();
    const point = requirePoint(args);
    return mapFramePoint(frame, viewport, point.x, point.y);
  }

  async function capturePage(): Promise<{ image: ToolImage; frame: FrameSize; viewport: ViewportSize }> {
    const dpr = window.devicePixelRatio || 1;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const viewport: ViewportSize = { width, height, dpr };

    let scenePng: string | null = null;
    const sceneCanvas = viewer.getCanvas();
    if (sceneCanvas) {
      const rect = sceneCanvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        try {
          const captured = await viewer.capturePng({
            width: Math.max(1, Math.round(rect.width * dpr)),
            height: Math.max(1, Math.round(rect.height * dpr)),
          });
          scenePng = captured.data;
        } catch {
          scenePng = null;
        }
      }
    }

    let rendered: HTMLCanvasElement;
    try {
      rendered = await html2canvas(document.body, {
        backgroundColor: '#ffffff',
        scale: dpr,
        useCORS: true,
        logging: false,
        width,
        height,
        windowWidth: width,
        windowHeight: height,
        scrollX: 0,
        scrollY: 0,
        onclone: (clonedDoc) => {
          if (!scenePng) return;
          const clonedCanvas = clonedDoc.querySelector<HTMLCanvasElement>('canvas.scene-canvas');
          if (!clonedCanvas) return;
          const img = clonedDoc.createElement('img');
          img.src = `data:image/png;base64,${scenePng}`;
          img.className = clonedCanvas.className;
          img.style.cssText = 'display:block;width:100%;height:100%;';
          clonedCanvas.replaceWith(img);
        },
      });
    } catch (error) {
      throw new ToolFailure(
        'INTERNAL',
        `页面截图失败：${error instanceof Error ? error.message : String(error)}`,
        '请刷新页面后重试。',
      );
    }

    const dataUrl = rendered.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    const data = comma >= 0 ? dataUrl.slice(comma + 1) : '';
    const frame: FrameSize = { width: rendered.width, height: rendered.height };
    return {
      frame,
      viewport,
      image: { mimeType: 'image/png', data, width: frame.width, height: frame.height },
    };
  }

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    await nextFrames(2);
  }

  function performClick(
    point: { x: number; y: number },
    kind: 'single' | 'double' | 'right',
    cursorVisible: boolean,
  ): void {
    const target = hitTest(point.x, point.y);
    showCursor(point, 'click', cursorVisible);
    const down: PointerButtonState =
      kind === 'right' ? { button: 2, buttons: 2 } : { button: 0, buttons: 1 };
    const up: PointerButtonState =
      kind === 'right' ? { button: 2, buttons: 0 } : { button: 0, buttons: 0 };

    withPointerCaptureTolerance(() => {
      dispatchPointer(target, 'pointermove', point.x, point.y, { button: 0, buttons: 0 });
      dispatchMouse(target, 'mousemove', point.x, point.y, { button: 0, buttons: 0 });
      dispatchPointer(target, 'pointerdown', point.x, point.y, down);
      dispatchMouse(target, 'mousedown', point.x, point.y, down);
      dispatchPointer(target, 'pointerup', point.x, point.y, up);
      dispatchMouse(target, 'mouseup', point.x, point.y, up);
      if (kind === 'right') {
        dispatchMouse(target, 'contextmenu', point.x, point.y, up, 1);
      } else if (kind === 'double') {
        dispatchMouse(target, 'click', point.x, point.y, up, 1);
        dispatchMouse(target, 'click', point.x, point.y, up, 2);
        dispatchMouse(target, 'dblclick', point.x, point.y, up, 2);
      } else {
        dispatchMouse(target, 'click', point.x, point.y, up, 1);
      }
    });

    if (isEditable(target)) target.focus({ preventScroll: true });
  }

  function performMove(point: { x: number; y: number }, cursorVisible: boolean): void {
    const target = hitTest(point.x, point.y);
    showCursor(point, 'move', cursorVisible);
    dispatchPointer(target, 'pointermove', point.x, point.y, { button: 0, buttons: 0 });
    dispatchMouse(target, 'mousemove', point.x, point.y, { button: 0, buttons: 0 });
  }

  function performDrag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    cursorVisible: boolean,
  ): void {
    const target = hitTest(from.x, from.y);
    showCursor(from, 'move', cursorVisible);
    withPointerCaptureTolerance(() => {
      dispatchPointer(target, 'pointerdown', from.x, from.y, { button: 0, buttons: 1 });
      dispatchMouse(target, 'mousedown', from.x, from.y, { button: 0, buttons: 1 });
      for (let step = 1; step <= DRAG_STEPS; step += 1) {
        const x = from.x + ((to.x - from.x) * step) / DRAG_STEPS;
        const y = from.y + ((to.y - from.y) * step) / DRAG_STEPS;
        const moveTarget = hitTest(x, y);
        dispatchPointer(moveTarget, 'pointermove', x, y, { button: 0, buttons: 1 });
        dispatchMouse(moveTarget, 'mousemove', x, y, { button: 0, buttons: 1 });
      }
      dispatchPointer(target, 'pointerup', to.x, to.y, { button: 0, buttons: 0 });
      dispatchMouse(target, 'mouseup', to.x, to.y, { button: 0, buttons: 0 });
    });
    showCursor(to, 'move', cursorVisible);
  }

  function performType(text: string, point: { x: number; y: number } | null, cursorVisible: boolean): void {
    if (point) {
      performClick(point, 'single', cursorVisible);
      const clicked = hitTest(point.x, point.y);
      if (isEditable(clicked)) clicked.focus({ preventScroll: true });
    }
    const active = document.activeElement;
    if (!isEditable(active)) {
      throw new ToolFailure(
        'PRECONDITION',
        '当前焦点不是可输入元素',
        '先用 click 点击输入框（或给 type 提供 x/y），再输入文本。',
      );
    }
    active.focus({ preventScroll: true });
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      if (active.selectionStart === 0 && active.selectionEnd === 0 && active.value.length > 0) {
        active.setSelectionRange(active.value.length, active.value.length);
      }
      const start = active.selectionStart ?? active.value.length;
      const end = active.selectionEnd ?? start;
      active.setRangeText(text, start, end, 'end');
      active.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }),
      );
      active.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    document.execCommand('insertText', false, text);
  }

  function performKey(key: string): void {
    const active = document.activeElement;
    const target: EventTarget = active && active !== document.body ? active : document.body;
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true }),
    );
    target.dispatchEvent(
      new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true, composed: true }),
    );
  }

  function performScroll(
    deltaX: number,
    deltaY: number,
    repeat: number,
    point: { x: number; y: number } | null,
    cursorVisible: boolean,
  ): void {
    const target = point ? hitTest(point.x, point.y) : document.body;
    if (point) showCursor(point, 'move', cursorVisible);
    const scrollable = point ? findScrollable(target) : findScrollable(document.body);
    const scrollingElement = document.scrollingElement;
    for (let i = 0; i < repeat; i += 1) {
      target.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: point?.x ?? window.innerWidth / 2,
          clientY: point?.y ?? window.innerHeight / 2,
          deltaX,
          deltaY,
        }),
      );
      if (scrollable) {
        scrollable.scrollLeft += deltaX;
        scrollable.scrollTop += deltaY;
      } else if (scrollingElement) {
        scrollingElement.scrollLeft += deltaX;
        scrollingElement.scrollTop += deltaY;
      }
    }
  }

  return async (rawArgs: unknown): Promise<CuaResult> => {
    const args = asRecord(rawArgs);
    const action = typeof args.action === 'string' ? args.action : '';
    const cursorVisible = args.showCursor !== false;

    if (action === 'screenshot') {
      // No action: the caller only wants the current page image.
    } else if (action === 'click' || action === 'double_click' || action === 'right_click') {
      const point = toViewportPoint(args);
      performClick(
        point,
        action === 'double_click' ? 'double' : action === 'right_click' ? 'right' : 'single',
        cursorVisible,
      );
    } else if (action === 'move') {
      performMove(toViewportPoint(args), cursorVisible);
    } else if (action === 'drag') {
      const from = toViewportPoint(args);
      const x2 = numberArg(args, 'x2');
      const y2 = numberArg(args, 'y2');
      if (x2 === undefined || y2 === undefined) {
        throw new ToolFailure('INVALID_ARG', 'drag 需要 x2 / y2', '请提供拖拽终点坐标。');
      }
      const { frame, viewport } = requireFrame();
      const to = mapFramePoint(frame, viewport, x2, y2);
      performDrag(from, to, cursorVisible);
    } else if (action === 'type') {
      const text = typeof args.text === 'string' ? args.text : '';
      if (!text) throw new ToolFailure('INVALID_ARG', 'type 需要非空 text', '请提供要输入的文本。');
      const point = hasPoint(args) ? toViewportPoint(args) : null;
      performType(text, point, cursorVisible);
    } else if (action === 'key') {
      const key = typeof args.key === 'string' ? args.key : '';
      if (!key) throw new ToolFailure('INVALID_ARG', 'key 需要按键名', '例如 Enter、Escape、Tab。');
      performKey(key);
    } else if (action === 'scroll') {
      const deltaX = numberArg(args, 'deltaX') ?? 0;
      const deltaY = numberArg(args, 'deltaY') ?? 0;
      if (deltaX === 0 && deltaY === 0) {
        throw new ToolFailure('INVALID_ARG', 'scroll 需要非零 deltaX 或 deltaY', '请提供滚动量。');
      }
      const repeat = Math.min(20, Math.max(1, Math.trunc(numberArg(args, 'repeat') ?? 1)));
      const point = hasPoint(args) ? toViewportPoint(args) : null;
      performScroll(deltaX, deltaY, repeat, point, cursorVisible);
    } else if (action === 'wait') {
      const ms = Math.min(5000, Math.max(50, numberArg(args, 'ms') ?? 300));
      await new Promise((resolve) => setTimeout(resolve, ms));
    } else {
      throw new ToolFailure(
        'INVALID_ARG',
        `未知 computer_use action：${action || '(空)'}`,
        '可用动作：screenshot、click、double_click、right_click、move、type、key、scroll、drag、wait。',
      );
    }

    if (action !== 'screenshot') await settle();
    const { frame, viewport, image } = await capturePage();
    lastFrame = frame;
    lastViewport = viewport;

    const state: SceneState = store.getState();
    const x = numberArg(args, 'x');
    const y = numberArg(args, 'y');
    const data = {
      action,
      screenshot: frame,
      viewport,
      ...(x !== undefined || y !== undefined ? { coordinates: { x, y } } : {}),
      note: 'x/y 使用该截图像素坐标（宽高以 screenshot 为准，可能是设备像素）；工具会自动换算到页面 CSS 坐标。',
    };
    const digest = toDigest(state);
    return { data, digest, revision: state.revision, image };
  };
}
