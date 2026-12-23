import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { SceneState } from '@scenepilot/protocol';

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, '../../..');
const reportsDir = join(projectRoot, 'reports');

interface DebugApi {
  ready: boolean;
  backend: 'webgpu' | 'webgl' | null;
  bridge: { getStatus(): string } | null;
  capture(options?: { width?: number; height?: number; views?: string[] }): Promise<{
    data: string;
    width: number;
    height: number;
  }>;
  state(): SceneState;
  store: { dispatch(command: unknown): Promise<SceneState> };
  viewer: {
    project(world: [number, number, number]): { x: number; y: number; visible: boolean };
    pick(
      x: number,
      y: number,
    ): Promise<{
      entityId: string;
      faceIndex: number;
      worldPoint: [number, number, number];
    } | null>;
    getBackend(): 'webgpu' | 'webgl' | null;
    getCanvas(): HTMLCanvasElement | null;
    getHoveredEntityId(): string | null;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readDevInfo(): { url: string; token: string } {
  const envUrl = process.env.SCENEPILOT_URL;
  if (envUrl) return { url: envUrl, token: process.env.SCENEPILOT_TOKEN ?? '' };
  const file = join(projectRoot, '.scenepilot-dev.json');
  if (!existsSync(file)) {
    throw new Error('缺少 .scenepilot-dev.json：请先运行 pnpm dev（或设置 SCENEPILOT_URL）');
  }
  const info = JSON.parse(readFileSync(file, 'utf8')) as { url: string; token: string };
  return info;
}

function withRequestedBackend(url: string): string {
  const forced = process.env.SCENEPILOT_FORCE_BACKEND;
  if (!forced) return url;
  const parsed = new URL(url);
  parsed.searchParams.set('backend', forced);
  return parsed.toString();
}

async function getState(page: Page): Promise<SceneState> {
  return page.evaluate(() => {
    const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
    if (!current) throw new Error('missing debug api');
    return current.state();
  });
}

async function capture(
  page: Page,
  options: { width: number; height: number; views?: string[] },
): Promise<{
  data: string;
  width: number;
  height: number;
}> {
  return page.evaluate(async (opts) => {
    const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
    if (!current) throw new Error('missing debug api');
    return current.capture(opts);
  }, options);
}

async function main(): Promise<void> {
  const dev = readDevInfo();
  mkdirSync(reportsDir, { recursive: true });
  const errors: string[] = [];

  let browser: Browser;
  let ownsBrowser = false;
  const cdpUrl = process.env.SCENEPILOT_CDP_URL;
  if (cdpUrl) {
    console.log(`[e2e] connecting to existing Chrome at ${cdpUrl}`);
    browser = await chromium.connectOverCDP(cdpUrl);
  } else {
    const executablePath =
      process.env.CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    console.log(`[e2e] launching headless Chrome: ${executablePath}`);
    browser = await chromium.launch({
      headless: true,
      executablePath: existsSync(executablePath) ? executablePath : undefined,
      args: [
        '--enable-unsafe-webgpu',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--hide-scrollbars',
      ],
    });
    ownsBrowser = true;
  }

  const contexts = browser.contexts();
  const context = contexts[0] ?? (await browser.newContext({ viewport: { width: 1600, height: 1000 } }));
  // The bridge intentionally accepts one browser session; close stale tabs from
  // earlier runs so they cannot replace this page with a 4002 close.
  for (const existing of context.pages()) {
    await existing.close().catch(() => undefined);
  }
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });

  try {
    console.log(`[e2e] opening ${dev.url.replace(/token=[^&]+/, 'token=***')}`);
    await page.goto(withRequestedBackend(dev.url), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __scenepilot?: DebugApi }).__scenepilot?.ready),
      null,
      { timeout: 30_000 },
    );
    await page.waitForFunction(
      () =>
        (window as unknown as { __scenepilot?: DebugApi }).__scenepilot?.bridge?.getStatus() ===
        'connected',
      null,
      { timeout: 15_000 },
    );
    await sleep(1200);

    const initial = await getState(page);
    if (Object.keys(initial.entities).length !== 4) {
      throw new Error(`expected 4 entities, got ${Object.keys(initial.entities).length}`);
    }
    if (Object.keys(initial.fields).length !== 3) {
      throw new Error(`expected 3 fields, got ${Object.keys(initial.fields).length}`);
    }
    const backend = await page.evaluate(() => {
      const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
      return current?.backend ?? current?.viewer.getBackend() ?? null;
    });
    const forcedBackend = process.env.SCENEPILOT_FORCE_BACKEND;
    if (backend !== 'webgpu' && backend !== 'webgl') {
      throw new Error(`unexpected renderer backend: ${String(backend)}`);
    }
    if (forcedBackend === 'webgl' && backend !== 'webgl') {
      throw new Error(`expected WebGL2 fallback, got ${backend}`);
    }
    console.log(`[e2e] renderer backend: ${backend === 'webgpu' ? 'WebGPU' : 'WebGL2 fallback'}`);
    const canvasInfo = await page.evaluate(() => {
      const canvas = document.querySelector('canvas');
      return canvas ? { width: canvas.width, height: canvas.height } : null;
    });
    if (!canvasInfo || canvasInfo.width === 0 || canvasInfo.height === 0) {
      throw new Error('WebGL canvas missing or zero-sized');
    }

    const png = await capture(page, { width: 800, height: 600 });
    const captureBuffer = Buffer.from(png.data, 'base64');
    if (captureBuffer.length < 8 || captureBuffer.subarray(1, 4).toString() !== 'PNG') {
      throw new Error('viewer.capture did not return a valid PNG');
    }
    writeFileSync(join(reportsDir, 'browser-capture.png'), captureBuffer);
    await page.screenshot({ path: join(reportsDir, 'browser-initial.png'), fullPage: false });

    const pickProbe = await page.evaluate(async () => {
      const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
      if (!current) throw new Error('missing debug api');
      // A point on the left wing surface (part-level pick test).
      const projected = current.viewer.project([0.3, 1.8, 0.13]);
      const canvas = current.viewer.getCanvas();
      if (!canvas) throw new Error('missing canvas');
      const rect = canvas.getBoundingClientRect();
      const pick = await current.viewer.pick(projected.x, projected.y);
      return { projected, rect: { left: rect.left, top: rect.top }, pick };
    });
    if (!pickProbe.pick) throw new Error('GPU pick returned null on the left wing');
    if (pickProbe.pick.entityId !== 'e_wing_left') {
      throw new Error(`GPU pick returned ${pickProbe.pick.entityId}, expected e_wing_left`);
    }
    if (pickProbe.pick.faceIndex < 0) throw new Error('GPU pick returned a negative face index');

    // Part-level hover: only leftWing should highlight.
    await page.mouse.move(pickProbe.rect.left + pickProbe.projected.x, pickProbe.rect.top + pickProbe.projected.y);
    await sleep(350);
    const hoveredEntity = await page.evaluate(() => {
      const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
      if (!current) throw new Error('missing debug api');
      return current.viewer.getHoveredEntityId();
    });
    if (hoveredEntity !== 'e_wing_left') {
      throw new Error(`hover resolved ${hoveredEntity ?? 'null'}, expected e_wing_left`);
    }
    await page.screenshot({ path: join(reportsDir, 'browser-hover.png'), fullPage: false });

    await page.mouse.click(
      pickProbe.rect.left + pickProbe.projected.x,
      pickProbe.rect.top + pickProbe.projected.y,
    );
    // Picking is an async GPU readback on WebGPURenderer and can take longer
    // than a frame on the software WebGL2 fallback; wait for the selection.
    await page
      .waitForFunction(
        () => {
          const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
          const selection = current?.state().selection ?? [];
          return selection.length === 1 && selection[0] === 'e_wing_left';
        },
        null,
        { timeout: 10_000 },
      )
      .catch(() => undefined);
    await sleep(350);
    const selectedState = await getState(page);
    if (selectedState.selection.length !== 1 || selectedState.selection[0] !== 'e_wing_left') {
      throw new Error(`selection is [${selectedState.selection.join(', ')}], expected only e_wing_left`);
    }
    for (const entity of Object.values(selectedState.entities)) {
      if (entity.id !== 'e_wing_left' && entity.visible !== true) {
        throw new Error(`selecting leftWing unexpectedly changed ${entity.id} visibility`);
      }
    }
    await page.screenshot({ path: join(reportsDir, 'browser-selected.png'), fullPage: false });

    // Toolbar camera preset path (UI -> store -> viewer).
    await page.click('[data-preset="top"]');
    await sleep(500);
    const topState = await getState(page);
    if (topState.camera.preset !== 'top') {
      throw new Error(`toolbar camera preset did not apply (got ${topState.camera.preset})`);
    }
    await page.click('[data-preset="iso"]');
    await sleep(400);

    const bridgeStatus = await page.evaluate(
      () => document.querySelector('.bridge-status')?.getAttribute('data-status') ?? null,
    );
    if (bridgeStatus !== 'connected') throw new Error(`bridge status ${bridgeStatus}`);

    const finalCapture = await capture(page, { width: 1280, height: 960 });
    writeFileSync(
      join(reportsDir, 'browser-final-capture.png'),
      Buffer.from(finalCapture.data, 'base64'),
    );
    const threeView = await capture(page, {
      width: 1200,
      height: 900,
      views: ['front', 'top', 'left'],
    });
    writeFileSync(join(reportsDir, 'browser-threeview.png'), Buffer.from(threeView.data, 'base64'));
    await page.screenshot({ path: join(reportsDir, 'browser-final.png'), fullPage: false });

    // Clean three-view for docs: clear selection and capture the default scene.
    await page.evaluate(async () => {
      const current = (window as unknown as { __scenepilot?: DebugApi }).__scenepilot;
      if (!current) throw new Error('missing debug api');
      await current.store.dispatch({ type: 'select', ids: [] });
    });
    await sleep(200);
    const cleanThreeView = await capture(page, {
      width: 1200,
      height: 900,
      views: ['front', 'top', 'left'],
    });
    writeFileSync(
      join(reportsDir, 'browser-threeview-clean.png'),
      Buffer.from(cleanThreeView.data, 'base64'),
    );

    console.log('');
    console.log('browser e2e: PASS');
    const finalState = await getState(page);
    console.log(`  entities: ${Object.keys(finalState.entities).length}`);
    console.log(`  camera: ${finalState.camera.preset ?? 'default'}`);
    console.log(`  screenshots: reports/browser-*.png`);
    if (errors.length > 0) {
      console.log('');
      console.log('browser console errors (non-fatal):');
      for (const message of errors.slice(0, 10)) console.log(`  - ${message}`);
    }
  } finally {
    await page.close().catch(() => undefined);
    if (ownsBrowser || process.env.SCENEPILOT_CLOSE_BROWSER === '1') {
      await browser.close().catch(() => undefined);
    }
  }
}

main().catch((error: unknown) => {
  console.error('[e2e] FAIL', error);
  process.exitCode = 1;
});
