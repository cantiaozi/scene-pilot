import { describe, expect, it } from 'vitest';
import { ToolFailure, createSyntheticState } from '@scenepilot/protocol';
import { SceneStore } from '../src/store/sceneStore.js';

function makeStore() {
  const updates: number[] = [];
  const store = new SceneStore(createSyntheticState(), {
    onState: (next) => updates.push(next.revision),
  });
  return { store, updates };
}

describe('SceneStore', () => {
  it('serializes concurrent dispatches and preserves command order', async () => {
    const { store, updates } = makeStore();
    const results = await Promise.all([
      store.dispatch({ type: 'setVisibility', ids: ['e_wing_left'], visible: false }),
      store.dispatch({ type: 'setVisibility', ids: ['e_wing_right'], visible: false }),
      store.dispatch({ type: 'select', ids: ['e_fuselage'] }),
    ]);
    expect(results.map((state) => state.revision)).toEqual([1, 2, 3]);
    expect(updates).toEqual([1, 2, 3]);
    expect(store.getState().entities.e_wing_left.visible).toBe(false);
    expect(store.getState().entities.e_wing_right.visible).toBe(false);
    expect(store.getState().selection).toEqual(['e_fuselage']);
  });

  it('supports undo and redo with snapshot equality', async () => {
    const { store } = makeStore();
    const initial = structuredClone(store.getState());
    const after = await store.dispatch({ type: 'setVisibility', ids: ['e_tail'], visible: false });
    expect(after.revision).toBe(1);

    const undone = await store.undo();
    expect(undone).toEqual(initial);
    expect(store.canRedo).toBe(true);

    const redone = await store.redo();
    expect(redone).toEqual(after);
    expect(store.canUndo).toBe(true);
  });

  it('returns null at the history boundaries', async () => {
    const { store } = makeStore();
    expect(await store.undo()).toBeNull();
    expect(await store.redo()).toBeNull();
  });

  it('replaces state without polluting history', async () => {
    const { store } = makeStore();
    const snapshot = structuredClone(store.getState());
    await store.dispatch({ type: 'setVisibility', ids: ['e_tail'], visible: false });
    await store.replaceState(snapshot);
    expect(store.getState()).toEqual(snapshot);
    expect(store.canUndo).toBe(true);
    expect(await store.undo()).toEqual(snapshot);
  });

  it('does not reject the queue after a failed command', async () => {
    const { store } = makeStore();
    await expect(
      store.dispatch({ type: 'setVisibility', ids: ['missing'], visible: false }),
    ).rejects.toBeInstanceOf(ToolFailure);
    const next = await store.dispatch({ type: 'select', ids: ['e_fuselage'] });
    expect(next.revision).toBe(1);
  });

  it('safeDispatch swallows ToolFailure for interactive actions', async () => {
    const { store } = makeStore();
    const result = await store.safeDispatch({ type: 'setSlice', enabled: true });
    expect(result).toBeNull();
    expect(store.getState().revision).toBe(0);
  });

  it('caps history to the configured limit', async () => {
    const store = new SceneStore(createSyntheticState(), { historyLimit: 3 });
    for (let i = 0; i < 6; i += 1) {
      await store.dispatch({ type: 'select', ids: i % 2 === 0 ? ['e_fuselage'] : ['e_tail'] });
    }
    let undone = 0;
    while (store.canUndo) {
      await store.undo();
      undone += 1;
    }
    expect(undone).toBeLessThanOrEqual(2);
  });
});
