import {
  applyCommand,
  ToolFailure,
  type Command,
  type SceneState,
} from '@scenepilot/protocol';

export interface SceneStoreOptions {
  historyLimit?: number;
  /** Renderer projection hook. Called synchronously after every state transition. */
  onState?: (next: SceneState, previous: SceneState) => void;
}

type Listener = (next: SceneState, previous: SceneState) => void;

/**
 * SceneState is the single source of truth (AD-05). Commands are serialized
 * through a promise queue (ARCHITECTURE §7.6) and pure-applied by protocol.
 */
export class SceneStore {
  private state: SceneState;
  private queue: Promise<void> = Promise.resolve();
  private history: SceneState[] = [];
  private index = 0;
  private readonly listeners = new Set<Listener>();
  private readonly historyLimit: number;
  private readonly onState?: (next: SceneState, previous: SceneState) => void;

  constructor(initial: SceneState, options: SceneStoreOptions = {}) {
    this.state = initial;
    this.history = [initial];
    this.historyLimit = Math.max(2, options.historyLimit ?? 50);
    this.onState = options.onState;
  }

  getState(): SceneState {
    return this.state;
  }

  get canUndo(): boolean {
    return this.index > 0;
  }

  get canRedo(): boolean {
    return this.index < this.history.length - 1;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispatch(command: Command): Promise<SceneState> {
    const task = this.queue.then(() => {
      const previous = this.state;
      const next = applyCommand(previous, command);
      this.state = next;
      this.pushHistory(next);
      this.emit(next, previous);
      return next;
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** Roll back the scene without polluting history (used by tool snapshots). */
  replaceState(next: SceneState): Promise<SceneState> {
    const task = this.queue.then(() => {
      const previous = this.state;
      this.state = structuredClone(next);
      this.emit(this.state, previous);
      return this.state;
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  undo(): Promise<SceneState | null> {
    const task = this.queue.then(() => {
      if (this.index <= 0) return null;
      const previous = this.state;
      this.index -= 1;
      this.state = structuredClone(this.history[this.index]);
      this.emit(this.state, previous);
      return this.state;
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  redo(): Promise<SceneState | null> {
    const task = this.queue.then(() => {
      if (this.index >= this.history.length - 1) return null;
      const previous = this.state;
      this.index += 1;
      this.state = structuredClone(this.history[this.index]);
      this.emit(this.state, previous);
      return this.state;
    });
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  /** Guard used by interactive UI actions that should never break the scene. */
  async safeDispatch(command: Command): Promise<SceneState | null> {
    try {
      return await this.dispatch(command);
    } catch (error) {
      if (error instanceof ToolFailure) return null;
      throw error;
    }
  }

  private pushHistory(state: SceneState): void {
    this.history = this.history.slice(0, this.index + 1);
    this.history.push(state);
    this.index += 1;
    if (this.history.length > this.historyLimit) {
      this.history.shift();
      this.index -= 1;
    }
  }

  private emit(next: SceneState, previous: SceneState): void {
    this.onState?.(next, previous);
    for (const listener of this.listeners) listener(next, previous);
  }
}
