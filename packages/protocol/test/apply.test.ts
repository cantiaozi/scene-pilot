import { describe, expect, it } from 'vitest';
import {
  TOOL_NAME_PATTERN,
  TOOL_NAMES,
  ToolFailure,
  applyCommand,
  createSyntheticState,
  getToolDefinition,
  toDigest,
  toMcpToolDefinitions,
  toSceneDescribeData,
  validateArgs,
  type SceneState,
} from '@scenepilot/protocol';

function codeOf(fn: () => unknown): string {
  try {
    fn();
    return 'NO_ERROR';
  } catch (error) {
    if (error instanceof ToolFailure) return error.code;
    throw error;
  }
}

function withField(state: SceneState = createSyntheticState()): SceneState {
  return applyCommand(state, {
    type: 'showField',
    name: 'PressureCoefficient',
    colormap: 'turbo',
    range: [-1, 1],
  });
}

describe('applyCommand invariants', () => {
  it('is pure and increments revision', () => {
    const state = createSyntheticState();
    const snapshot = structuredClone(state);
    const next = applyCommand(state, { type: 'setVisibility', ids: ['e_wing_left'], visible: false });
    expect(state).toEqual(snapshot);
    expect(next).not.toBe(state);
    expect(next.revision).toBe(state.revision + 1);
    expect(next.entities.e_wing_left.visible).toBe(false);
    expect(next.entities.e_wing_right.visible).toBe(true);
  });

  it('rejects unknown entity ids with NOT_FOUND', () => {
    const state = createSyntheticState();
    expect(codeOf(() => applyCommand(state, { type: 'setVisibility', ids: ['e_99'], visible: false }))).toBe(
      'NOT_FOUND',
    );
  });

  it('rejects an empty visibility list', () => {
    expect(codeOf(() => applyCommand(createSyntheticState(), { type: 'setVisibility', ids: [], visible: false }))).toBe(
      'INVALID_ARG',
    );
  });

  it('requires a visible field before enabling a slice', () => {
    expect(codeOf(() => applyCommand(createSyntheticState(), { type: 'setSlice', enabled: true, axis: 'y', position: 0 }))).toBe(
      'PRECONDITION',
    );
  });

  it('rejects slice positions outside the model bounds', () => {
    const field = withField();
    expect(codeOf(() => applyCommand(field, { type: 'setSlice', enabled: true, axis: 'y', position: 99 }))).toBe(
      'OUT_OF_BOUNDS',
    );
  });

  it('rejects reversed and non-finite ranges', () => {
    const state = createSyntheticState();
    expect(
      codeOf(() =>
        applyCommand(state, { type: 'showField', name: 'PressureCoefficient', range: [1, -1] }),
      ),
    ).toBe('INVALID_ARG');
    expect(
      codeOf(() =>
        applyCommand(state, { type: 'showField', name: 'PressureCoefficient', range: [Number.NaN, 1] }),
      ),
    ).toBe('INVALID_ARG');
  });

  it('rejects a component on a scalar field', () => {
    expect(
      codeOf(() =>
        applyCommand(createSyntheticState(), { type: 'showField', name: 'PressureCoefficient', component: 'x' }),
      ),
    ).toBe('INVALID_ARG');
  });

  it('accepts a component on a vector field', () => {
    const next = applyCommand(createSyntheticState(), {
      type: 'showField',
      name: 'Velocity',
      component: 'y',
    });
    expect(next.display.field?.component).toBe('y');
  });

  it('disables slicing when the field becomes invisible', () => {
    const sliced = applyCommand(withField(), { type: 'setSlice', enabled: true, axis: 'y', position: 0 });
    const hidden = applyCommand(sliced, { type: 'showField', name: 'PressureCoefficient', visible: false });
    expect(hidden.display.slice?.enabled).toBe(false);
  });

  it('computes Z-up camera presets and fitAll', () => {
    const next = applyCommand(createSyntheticState(), { type: 'setCamera', preset: 'top', fitAll: true });
    expect(next.camera.preset).toBe('top');
    expect(next.camera.position[2]).toBeGreaterThan(0);
    expect(next.camera.up[2]).toBeLessThan(0.01);
  });

  it('accepts an orbit pose without changing revision history semantics', () => {
    const state = createSyntheticState();
    const next = applyCommand(state, {
      type: 'setCameraPose',
      position: [1, 2, 3],
      target: [0, 0, 0],
      up: [0, 0, 1],
    });
    expect(next.camera.preset).toBeNull();
    expect(next.camera.position).toEqual([1, 2, 3]);
    expect(next.revision).toBe(1);
  });

  it('deduplicates probes at the same world point and caps the list at 50', () => {
    let state = createSyntheticState();
    const add = (value: number): SceneState => {
      state = applyCommand(state, {
        type: 'addProbe',
        entityId: 'e_fuselage',
        field: 'PressureCoefficient',
        world: [0, 0, 0],
        value,
      });
      return state;
    };
    add(0.1);
    add(0.2);
    expect(state.probes).toHaveLength(1);
    expect(state.probes[0].value).toBe(0.2);
    for (let i = 0; i < 60; i += 1) {
      add(i / 100);
    }
    expect(state.probes.length).toBeLessThanOrEqual(50);
  });
});

describe('digest and describe', () => {
  it('caps digest entities and marks truncation', () => {
    const base = createSyntheticState();
    const entities = { ...base.entities };
    for (let i = 0; i < 25; i += 1) {
      const source = base.entities.e_fuselage;
      entities[`e_copy_${i}`] = { ...source, id: `e_copy_${i}`, name: `Copy${i}` };
    }
    const state: SceneState = { ...base, entities };
    const digest = toDigest(state);
    expect(digest.entities).toHaveLength(20);
    expect(digest.entityCount).toBe(29);
    expect(digest.entitiesTruncated).toBe(true);
  });

  it('paginates scene_describe', () => {
    const data = toSceneDescribeData(createSyntheticState(), { page: 1, pageSize: 2 });
    expect(data.entities).toHaveLength(2);
    expect(data.totalEntities).toBe(4);
    expect(data.hasMore).toBe(true);
    const second = toSceneDescribeData(createSyntheticState(), { page: 2, pageSize: 2 });
    expect(second.entities).toHaveLength(2);
    expect(second.hasMore).toBe(false);
  });
});

describe('tool contract', () => {
  it('has 12 snake_case names that satisfy the MCP regex', () => {
    expect(TOOL_NAMES).toHaveLength(12);
    for (const name of TOOL_NAMES) expect(TOOL_NAME_PATTERN.test(name)).toBe(true);
    expect(TOOL_NAMES.some((name) => name.includes('.'))).toBe(false);
  });

  it('emits MCP definitions with strict JSON schema and annotations', () => {
    const definitions = toMcpToolDefinitions();
    expect(definitions).toHaveLength(12);
    for (const definition of definitions) {
      expect(definition.inputSchema.type).toBe('object');
      expect(definition.inputSchema.additionalProperties).toBe(false);
      expect(definition.title.length).toBeGreaterThan(0);
      expect(definition.annotations.readOnlyHint).toBeTypeOf('boolean');
    }
  });

  it('validates required fields and rejects unknown parameters', () => {
    const definition = getToolDefinition('field_show');
    expect(definition).toBeDefined();
    const missing = validateArgs(definition!.input, { colormap: 'turbo' });
    expect(missing.ok).toBe(false);

    const unknown = validateArgs(definition!.input, { name: 'PressureCoefficient', foo: 1 });
    expect(unknown.ok).toBe(false);

    const valid = validateArgs(definition!.input, { name: 'PressureCoefficient', range: [-1, 1] });
    expect(valid.ok).toBe(true);
  });

  it('applies defaults during validation', () => {
    const definition = getToolDefinition('scene_describe');
    const result = validateArgs(definition!.input, {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.detail).toBe('summary');
      expect(result.value.page).toBe(1);
    }
  });

  it('enforces enum and numeric bounds', () => {
    const definition = getToolDefinition('camera_set');
    expect(validateArgs(definition!.input, { preset: 'diagonal' }).ok).toBe(false);
    expect(validateArgs(definition!.input, { preset: 'front' }).ok).toBe(true);

    const capture = getToolDefinition('view_capture');
    expect(validateArgs(capture!.input, { width: 9999 }).ok).toBe(false);
    expect(validateArgs(capture!.input, { width: 1920, height: 1080 }).ok).toBe(true);
  });
});
