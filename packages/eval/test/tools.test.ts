import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRuntime } from '@scenepilot/mcp-server';
import {
  boundsCenter,
  createSyntheticState,
  type DisplayFieldState,
  type DisplaySliceState,
  type DisplayStreamlinesState,
  type SceneDescribeData,
  type ToolResult,
} from '@scenepilot/protocol';
import { SimulatedBridge } from '../src/simulatedBridge.js';

interface Harness {
  bridge: SimulatedBridge;
  runtime: ToolRuntime;
  reportsDir: string;
}

interface ProbeData {
  entityId: string;
  field: string;
  value: number;
  unit: string;
  worldPoint: [number, number, number];
}

interface FieldShowData {
  field: DisplayFieldState;
}

interface SliceData {
  slice: DisplaySliceState;
}

interface StreamlineData {
  streamlines: DisplayStreamlinesState;
}

interface CameraData {
  camera: { preset: string | null; target: [number, number, number] };
  durationMs?: number;
  preset?: string | null;
}

interface CaptureData {
  width: number;
  height: number;
  views: string[] | null;
}

interface ReportData {
  title: string;
  views: string[];
  htmlPath: string;
  pngPath: string;
  probeCount: number;
  htmlBytes: number;
}

let harness: Harness;

beforeEach(() => {
  const reportsDir = mkdtempSync(join(tmpdir(), 'scenepilot-tools-'));
  const bridge = new SimulatedBridge();
  const runtime = new ToolRuntime({
    bridge,
    reportsDir,
    webUrl: 'http://localhost:5173',
    logger: () => undefined,
  });
  harness = { bridge, runtime, reportsDir };
});

afterEach(() => {
  rmSync(harness.reportsDir, { recursive: true, force: true });
});

async function call(name: string, args: unknown = {}): Promise<ToolResult> {
  return harness.runtime.execute(name, args);
}

function ok(result: ToolResult): unknown {
  if (!result.ok) {
    throw new Error(`${result.error?.code ?? 'UNKNOWN'}: ${result.error?.message ?? 'tool failed'}`);
  }
  return result.data;
}

function fails(result: ToolResult, code: string): void {
  expect(result.ok, `expected ${code}, got success`).toBe(false);
  expect(result.error?.code).toBe(code);
}

function dataOf<T>(result: ToolResult): T {
  return ok(result) as T;
}

async function showPressure(): Promise<void> {
  const result = await call('field_show', {
    name: 'PressureCoefficient',
    colormap: 'turbo',
    range: [-1, 1],
  });
  expect(result.ok).toBe(true);
}

// ---------------------------------------------------------------------------
// 1. scene_describe
// ---------------------------------------------------------------------------
describe('scene_describe', () => {
  it('TC-01 returns model, entities, fields, display and camera', async () => {
    const result = await call('scene_describe', { detail: 'full' });
    const data = dataOf<SceneDescribeData>(result);
    expect(data.model.name).toBe('Synthetic Aircraft');
    expect(data.model.unit).toBe('m');
    expect(data.totalEntities).toBe(4);
    expect(data.entities.map((entity) => entity.id).sort()).toEqual([
      'e_fuselage',
      'e_tail',
      'e_wing_left',
      'e_wing_right',
    ]);
    expect(data.fields.map((field) => field.name).sort()).toEqual([
      'PressureCoefficient',
      'Temperature',
      'Velocity',
    ]);
    expect(data.camera.preset).toBe('iso');
    expect(data.display.background).toBe('#f3f5f5');
    expect(data.display.field).toBeNull();
    expect(result.image, 'read tools must not attach evidence screenshots').toBeUndefined();
    expect(result.meta.revision).toBe(0);
  });

  it('TC-02 supports summary + pagination', async () => {
    const summary = dataOf<SceneDescribeData>(await call('scene_describe', {}));
    expect(summary.page).toBe(1);
    expect(summary.pageSize).toBe(20);
    expect(summary.entities).toHaveLength(4);
    expect(summary.hasMore).toBe(false);

    const page2 = dataOf<SceneDescribeData>(await call('scene_describe', { page: 2 }));
    expect(page2.entities).toHaveLength(0);
    expect(page2.totalEntities).toBe(4);
    expect(page2.hasMore).toBe(false);
  });

  it('TC-03 rejects invalid detail/page', async () => {
    fails(await call('scene_describe', { detail: 'verbose' }), 'INVALID_ARG');
    fails(await call('scene_describe', { page: 0 }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 2. scene_find
// ---------------------------------------------------------------------------
describe('scene_find', () => {
  it('TC-04 finds by case-insensitive name fragment', async () => {
    const data = dataOf<{ ids: string[]; total: number }>(
      await call('scene_find', { nameLike: 'WING' }),
    );
    expect(data.ids.sort()).toEqual(['e_wing_left', 'e_wing_right']);
    expect(data.total).toBe(2);
  });

  it('TC-05 finds by entity type', async () => {
    const data = dataOf<{ ids: string[] }>(await call('scene_find', { type: 'surface' }));
    expect(data.ids.sort()).toEqual(['e_tail', 'e_wing_left', 'e_wing_right']);
  });

  it('TC-06 returns an empty match list for an unknown name', async () => {
    const data = dataOf<{ ids: string[]; total: number }>(
      await call('scene_find', { nameLike: 'not-a-part' }),
    );
    expect(data.ids).toEqual([]);
    expect(data.total).toBe(0);
  });

  it('TC-07 rejects a request without any condition', async () => {
    fails(await call('scene_find', {}), 'INVALID_ARG');
  });

  it('TC-08 rejects an unknown field filter', async () => {
    fails(await call('scene_find', { field: 'NoSuchField' }), 'NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// 3. scene_set_visibility
// ---------------------------------------------------------------------------
describe('scene_set_visibility', () => {
  it('TC-09 hides wings and returns evidence', async () => {
    const result = await call('scene_set_visibility', {
      ids: ['e_wing_left', 'e_wing_right'],
      visible: false,
    });
    const data = dataOf<{ ids: string[]; visible: boolean }>(result);
    expect(data.visible).toBe(false);
    const state = harness.bridge.getState();
    expect(state.entities.e_wing_left.visible).toBe(false);
    expect(state.entities.e_wing_right.visible).toBe(false);
    expect(state.entities.e_fuselage.visible).toBe(true);
    expect(result.image).toMatchObject({ width: 512, height: 384 });
    expect(result.meta.revision).toBe(1);
  });

  it('TC-10 shows hidden entities again', async () => {
    await call('scene_set_visibility', { ids: ['e_wing_left'], visible: false });
    const result = await call('scene_set_visibility', { ids: ['e_wing_left'], visible: true });
    expect(dataOf<{ visible: boolean }>(result).visible).toBe(true);
    expect(harness.bridge.getState().entities.e_wing_left.visible).toBe(true);
  });

  it('TC-11 rejects unknown ids without changing the scene', async () => {
    const before = harness.bridge.getState();
    fails(
      await call('scene_set_visibility', { ids: ['e_ghost'], visible: false }),
      'NOT_FOUND',
    );
    const after = harness.bridge.getState();
    expect(after.revision).toBe(before.revision);
    expect(after.entities.e_wing_left.visible).toBe(true);
  });

  it('TC-12 rejects empty ids and missing visible', async () => {
    fails(await call('scene_set_visibility', { ids: [], visible: false }), 'INVALID_ARG');
    fails(await call('scene_set_visibility', { ids: ['e_fuselage'] }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 4. camera_set
// ---------------------------------------------------------------------------
describe('camera_set', () => {
  it('TC-13 switches to a preset view', async () => {
    const result = await call('camera_set', { preset: 'top', fitAll: true });
    const data = dataOf<CameraData>(result);
    expect(data.preset).toBe('top');
    expect(data.camera.preset).toBe('top');
    expect(data.camera.target[2]).toBeGreaterThan(0);
    expect(result.image).toMatchObject({ width: 512, height: 384 });
  });

  it('TC-14 targets an entity center', async () => {
    const result = await call('camera_set', { preset: 'iso', target: 'e_wing_left' });
    const data = dataOf<CameraData>(result);
    const expected = boundsCenter(harness.bridge.getState().entities.e_wing_left.bounds);
    data.camera.target.forEach((value, index) => {
      expect(value).toBeCloseTo(expected[index], 4);
    });
  });

  it('TC-15 rejects invalid presets and unknown targets', async () => {
    fails(await call('camera_set', { preset: 'diagonal' }), 'INVALID_ARG');
    fails(await call('camera_set', { target: 'e_ghost' }), 'NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// 5. camera_animate
// ---------------------------------------------------------------------------
describe('camera_animate', () => {
  it('TC-16 animates to a preset with a duration', async () => {
    const result = await call('camera_animate', { preset: 'front', durationMs: 250 });
    const data = dataOf<CameraData>(result);
    expect(data.durationMs).toBe(250);
    expect(data.camera.preset).toBe('front');
    expect(result.image).toMatchObject({ width: 512, height: 384 });
  });

  it('TC-17 accepts the 600ms upper bound', async () => {
    const data = dataOf<CameraData>(
      await call('camera_animate', { preset: 'top', durationMs: 600 }),
    );
    expect(data.durationMs).toBe(600);
  });

  it('TC-18 rejects durations outside 0-600', async () => {
    fails(await call('camera_animate', { preset: 'top', durationMs: 601 }), 'INVALID_ARG');
    fails(await call('camera_animate', { preset: 'top', durationMs: -1 }), 'INVALID_ARG');
  });

  it('TC-19 rejects an unknown target', async () => {
    fails(
      await call('camera_animate', { preset: 'front', target: 'e_ghost' }),
      'NOT_FOUND',
    );
  });
});

// ---------------------------------------------------------------------------
// 6. field_list
// ---------------------------------------------------------------------------
describe('field_list', () => {
  it('TC-20 lists dimension, range and unit for all fields', async () => {
    const result = await call('field_list', {});
    const data = dataOf<Array<{ name: string; dimension: number; unit: string; min: number; max: number }>>(
      result,
    );
    expect(data).toHaveLength(3);
    const pressure = data.find((field) => field.name === 'PressureCoefficient');
    expect(pressure).toMatchObject({ dimension: 1, unit: '-' });
    const velocity = data.find((field) => field.name === 'Velocity');
    expect(velocity).toMatchObject({ dimension: 3, unit: 'm/s' });
    const temperature = data.find((field) => field.name === 'Temperature');
    expect(temperature).toMatchObject({ dimension: 1, unit: 'K' });
    expect(result.image).toBeUndefined();
  });

  it('TC-21 validates the scope entity', async () => {
    expect((await call('field_list', { scope: 'e_fuselage' })).ok).toBe(true);
    fails(await call('field_list', { scope: 'e_ghost' }), 'NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------
// 7. field_show
// ---------------------------------------------------------------------------
describe('field_show', () => {
  it('TC-22 shows a scalar field with colormap and range', async () => {
    const result = await call('field_show', {
      name: 'PressureCoefficient',
      colormap: 'viridis',
      range: [-0.8, 0.9],
    });
    const field = dataOf<FieldShowData>(result).field;
    expect(field).toMatchObject({
      name: 'PressureCoefficient',
      colormap: 'viridis',
      range: [-0.8, 0.9],
      component: 'magnitude',
      visible: true,
    });
    expect(harness.bridge.getState().display.field?.name).toBe('PressureCoefficient');
    expect(result.image).toMatchObject({ width: 512, height: 384 });
  });

  it('TC-23 supports a vector component', async () => {
    const field = dataOf<FieldShowData>(
      await call('field_show', { name: 'Velocity', component: 'y' }),
    ).field;
    expect(field).toMatchObject({ name: 'Velocity', component: 'y', visible: true });
  });

  it('TC-24 hides a field and disables its slice', async () => {
    await showPressure();
    await call('slice_set', { enabled: true, axis: 'y', position: 0 });
    const field = dataOf<FieldShowData>(
      await call('field_show', { name: 'PressureCoefficient', visible: false }),
    ).field;
    expect(field.visible).toBe(false);
    expect(harness.bridge.getState().display.field?.visible).toBe(false);
    expect(harness.bridge.getState().display.slice?.enabled).toBe(false);
  });

  it('TC-25 rejects unknown fields and invalid ranges', async () => {
    fails(await call('field_show', { name: 'NoSuchField' }), 'NOT_FOUND');
    fails(
      await call('field_show', { name: 'PressureCoefficient', range: [1, -1] }),
      'INVALID_ARG',
    );
    fails(await call('field_show', { name: 'PressureCoefficient', range: [1, 1] }), 'INVALID_ARG');
  });

  it('TC-26 rejects invalid colormap and scalar component', async () => {
    fails(
      await call('field_show', { name: 'PressureCoefficient', colormap: 'rainbow' }),
      'INVALID_ARG',
    );
    fails(
      await call('field_show', { name: 'PressureCoefficient', component: 'x' }),
      'INVALID_ARG',
    );
  });
});

// ---------------------------------------------------------------------------
// 8. slice_set
// ---------------------------------------------------------------------------
describe('slice_set', () => {
  it('TC-27 requires a visible field', async () => {
    fails(await call('slice_set', { enabled: true, axis: 'y', position: 0 }), 'PRECONDITION');
  });

  it('TC-28 enables, moves and disables a slice', async () => {
    await showPressure();
    const enabled = dataOf<SliceData>(
      await call('slice_set', { enabled: true, axis: 'y', position: 0 }),
    ).slice;
    expect(enabled).toEqual({ enabled: true, axis: 'y', position: 0 });
    const moved = dataOf<SliceData>(
      await call('slice_set', { enabled: true, axis: 'y', position: 0.5 }),
    ).slice;
    expect(moved.position).toBe(0.5);
    const disabled = dataOf<SliceData>(await call('slice_set', { enabled: false })).slice;
    expect(disabled.enabled).toBe(false);
    expect(disabled.axis).toBe('y');
  });

  it('TC-29 rejects out-of-bounds positions', async () => {
    await showPressure();
    fails(await call('slice_set', { enabled: true, axis: 'y', position: 99 }), 'OUT_OF_BOUNDS');
    fails(await call('slice_set', { enabled: true, axis: 'x', position: -99 }), 'OUT_OF_BOUNDS');
  });

  it('TC-30 rejects an invalid axis', async () => {
    await showPressure();
    fails(await call('slice_set', { enabled: true, axis: 'w', position: 0 }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 9. streamlines_configure
// ---------------------------------------------------------------------------
describe('streamlines_configure', () => {
  it('TC-31 enables streamlines with custom style', async () => {
    const result = await call('streamlines_configure', {
      enabled: true,
      width: 2.2,
      speed: 1.5,
      color: '#00aa66',
    });
    const streamlines = dataOf<StreamlineData>(result).streamlines;
    expect(streamlines).toEqual({ enabled: true, width: 2.2, speed: 1.5, color: '#00aa66' });
    expect(harness.bridge.getState().display.streamlines.enabled).toBe(true);
    expect(result.image).toMatchObject({ width: 512, height: 384 });
  });

  it('TC-32 disables streamlines and keeps styling', async () => {
    await call('streamlines_configure', { enabled: true, width: 2, speed: 2 });
    const streamlines = dataOf<StreamlineData>(
      await call('streamlines_configure', { enabled: false }),
    ).streamlines;
    expect(streamlines).toMatchObject({ enabled: false, width: 2, speed: 2 });
  });

  it('TC-33 rejects invalid width/speed/color', async () => {
    fails(await call('streamlines_configure', { enabled: true, width: 0.1 }), 'INVALID_ARG');
    fails(await call('streamlines_configure', { enabled: true, width: 8.1 }), 'INVALID_ARG');
    fails(await call('streamlines_configure', { enabled: true, speed: 21 }), 'INVALID_ARG');
    fails(await call('streamlines_configure', { enabled: true, color: 'blue' }), 'INVALID_ARG');
  });

  it('TC-34 requires enabled', async () => {
    fails(await call('streamlines_configure', { width: 2 }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 10. probe_query
// ---------------------------------------------------------------------------
describe('probe_query', () => {
  it('TC-35 reads a field value and leaves a probe marker', async () => {
    const result = await call('probe_query', {
      entityId: 'e_fuselage',
      field: 'PressureCoefficient',
    });
    const probe = dataOf<ProbeData>(result);
    expect(probe.entityId).toBe('e_fuselage');
    expect(probe.field).toBe('PressureCoefficient');
    expect(Number.isFinite(probe.value)).toBe(true);
    expect(probe.unit).toBe('-');
    expect(probe.worldPoint).toHaveLength(3);
    expect(harness.bridge.getState().probes).toHaveLength(1);
    expect(harness.bridge.getState().revision).toBe(1);
    expect(result.image).toBeUndefined();
  });

  it('TC-36 updates a duplicate probe instead of duplicating it', async () => {
    const args = { entityId: 'e_tail', field: 'PressureCoefficient' };
    await call('probe_query', args);
    await call('probe_query', args);
    expect(harness.bridge.getState().probes).toHaveLength(1);
  });

  it('TC-37 rejects unknown entities and fields', async () => {
    fails(
      await call('probe_query', { entityId: 'e_ghost', field: 'PressureCoefficient' }),
      'NOT_FOUND',
    );
    fails(
      await call('probe_query', { entityId: 'e_fuselage', field: 'NoSuchField' }),
      'NOT_FOUND',
    );
  });

  it('TC-38 requires entityId and field', async () => {
    fails(await call('probe_query', { entityId: 'e_fuselage' }), 'INVALID_ARG');
    fails(await call('probe_query', { field: 'PressureCoefficient' }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 11. view_capture
// ---------------------------------------------------------------------------
describe('view_capture', () => {
  it('TC-39 captures the current view with defaults', async () => {
    const result = await call('view_capture', {});
    const data = dataOf<CaptureData>(result);
    expect(data).toEqual({ width: 1280, height: 960, views: null });
    expect(result.image).toMatchObject({ mimeType: 'image/png', width: 1280, height: 960 });
    expect(harness.bridge.captures.at(-1)).toMatchObject({
      width: 1280,
      height: 960,
      views: null,
      explicit: true,
    });
  });

  it('TC-40 captures a labelled multi-view composite', async () => {
    const result = await call('view_capture', {
      width: 800,
      height: 600,
      views: ['front', 'top', 'left'],
    });
    const data = dataOf<CaptureData>(result);
    expect(data).toEqual({ width: 800, height: 600, views: ['front', 'top', 'left'] });
    expect(result.image).toMatchObject({ width: 800, height: 600 });
    expect(harness.bridge.captures.at(-1)?.views).toEqual(['front', 'top', 'left']);
  });

  it('TC-41 accepts the allowed size and view limits', async () => {
    expect((await call('view_capture', { width: 3840, height: 2160 })).ok).toBe(true);
    expect(
      (await call('view_capture', { views: ['front', 'top', 'left', 'iso'] })).ok,
    ).toBe(true);
  });

  it('TC-42 rejects sizes outside 256-3840 x 256-2160', async () => {
    fails(await call('view_capture', { width: 255 }), 'INVALID_ARG');
    fails(await call('view_capture', { width: 3841 }), 'INVALID_ARG');
    fails(await call('view_capture', { height: 2161 }), 'INVALID_ARG');
  });

  it('TC-43 rejects more than 4 views or an unknown view', async () => {
    fails(
      await call('view_capture', { views: ['front', 'top', 'left', 'iso', 'front'] }),
      'INVALID_ARG',
    );
    fails(await call('view_capture', { views: ['front', 'diagonal'] }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// 12. report_compose
// ---------------------------------------------------------------------------
describe('report_compose', () => {
  it('TC-44 writes an HTML + PNG report with probes', async () => {
    await call('probe_query', { entityId: 'e_fuselage', field: 'PressureCoefficient' });
    const result = await call('report_compose', {
      title: '压力系数报告',
      views: ['front', 'top', 'left'],
    });
    const data = dataOf<ReportData>(result);
    expect(data.title).toBe('压力系数报告');
    expect(data.views).toEqual(['front', 'top', 'left']);
    expect(data.probeCount).toBe(1);
    expect(data.htmlBytes).toBeGreaterThan(1000);
    expect(existsSync(data.htmlPath)).toBe(true);
    expect(existsSync(data.pngPath)).toBe(true);
    const html = readFileSync(data.htmlPath, 'utf8');
    expect(html).toContain('压力系数报告');
    expect(html).toContain('PressureCoefficient');
    expect(html).toContain('e_fuselage');
    expect(html).toContain('<table>');
    expect(html).toContain('#f4f5f7');
    expect(result.image).toMatchObject({ width: 1600, height: 1200 });
  });

  it('TC-45 can omit the probe table', async () => {
    await call('probe_query', { entityId: 'e_fuselage', field: 'PressureCoefficient' });
    const result = await call('report_compose', {
      title: '无探针报告',
      includeProbes: false,
    });
    const data = dataOf<ReportData>(result);
    const html = readFileSync(data.htmlPath, 'utf8');
    expect(html).toContain('本次报告没有探针数据');
    expect(html).not.toContain('<table>');
  });

  it('TC-46 uses the default views when omitted', async () => {
    const data = dataOf<ReportData>(await call('report_compose', { title: '默认视图报告' }));
    expect(data.title).toBe('默认视图报告');
    expect(data.views).toEqual(['front', 'top', 'left']);
  });

  it('TC-47 rejects empty titles and more than 4 views', async () => {
    fails(await call('report_compose', { title: '' }), 'INVALID_ARG');
    fails(
      await call('report_compose', {
        title: 'Too many views',
        views: ['front', 'top', 'left', 'iso', 'front'],
      }),
      'INVALID_ARG',
    );
  });

  it('TC-48 reports an unknown view', async () => {
    fails(await call('report_compose', { title: 'Bad view', views: ['diagonal'] }), 'INVALID_ARG');
  });
});

// ---------------------------------------------------------------------------
// Cross-cutting contract checks
// ---------------------------------------------------------------------------
describe('tool runtime contract', () => {
  it('TC-49 rejects unknown tool names', async () => {
    fails(await call('delete_everything', {}), 'NOT_FOUND');
  });

  it('TC-50 serves repeated requestId calls from the idempotency cache', async () => {
    const first = await call('scene_describe', { requestId: 'req-tc-50' });
    const second = await call('scene_describe', { requestId: 'req-tc-50' });
    expect(second).toBe(first);
    expect(second.meta.revision).toBe(first.meta.revision);
  });

  it('TC-51 scopes the idempotency cache per browser session', async () => {
    const requestId = 'req-tc-51';
    const first = await harness.runtime.execute('scene_describe', { requestId }, { sessionId: 'page-a' });
    const sameSession = await harness.runtime.execute(
      'scene_describe',
      { requestId },
      { sessionId: 'page-a' },
    );
    const otherSession = await harness.runtime.execute(
      'scene_describe',
      { requestId },
      { sessionId: 'page-b' },
    );

    expect(sameSession).toBe(first);
    expect(otherSession).not.toBe(first);
    expect(first.meta.revision).toBe(otherSession.meta.revision);
  });

  it('TC-52 does not serialize tool calls across sessions', async () => {
    let releaseSlow: (() => void) | null = null;
    const started: string[] = [];
    const base = harness.bridge;
    const gated = {
      isConnected: () => true,
      request: async <T,>(op: string, args: unknown, options?: { sessionId?: string }): Promise<T> => {
        const session = options?.sessionId ?? '-';
        started.push(session);
        if (session === 'slow') {
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
        }
        return base.request<T>(op, args, options);
      },
    };
    const runtime = new ToolRuntime({
      bridge: gated,
      reportsDir: harness.reportsDir,
      logger: () => undefined,
    });

    const slow = runtime.execute('scene_describe', {}, { sessionId: 'slow' });
    const fast = runtime.execute('scene_describe', {}, { sessionId: 'fast' });

    // With a single global queue the fast call could never start while slow is gated.
    await Promise.race([
      fast,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('fast session was blocked by slow session')), 500),
      ),
    ]);
    expect(started).toContain('fast');

    // TS cannot see the assignment that happens inside the gated request.
    (releaseSlow as (() => void) | null)?.();
    const slowResult = await slow;
    expect(slowResult.ok).toBe(true);
  });
});
