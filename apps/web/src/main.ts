import './styles.css';
import {
  createInitialState,
  type AgentMode,
  type CameraPreset,
  type PickResult,
  type SceneState,
} from '@scenepilot/protocol';
import {
  colormapCss,
  nextFrames,
  Viewer,
  type ModelBundle,
  type PngCapture,
  type ViewerStats,
} from '@scenepilot/viewer';
import { BridgeClient, BridgeToolError, resolveBridgeUrl, type BridgeStatus } from './bridge/client.js';
import { createSceneOps } from './app/sceneOps.js';
import { loadModelBundle } from './data/loader.js';
import { SceneStore } from './store/sceneStore.js';
import { ChatPanel } from './ui/ChatPanel.js';
import {
  downloadDataUrl,
  escapeHtml,
  formatNumber,
  timestamp,
} from './ui/dom.js';
import { buildLayout } from './ui/layout.js';
import { SceneTree } from './ui/SceneTree.js';
import { Toolbar } from './ui/Toolbar.js';
import { initToastRoot, showToast } from './ui/toast.js';
import { TracePanel } from './ui/TracePanel.js';
import type { HelloAckPayload } from '@scenepilot/protocol';

declare global {
  interface Window {
    __scenepilot?: {
      ready: boolean;
      store: SceneStore;
      viewer: Viewer;
      bridge: BridgeClient | null;
      chat: ChatPanel;
      trace: TracePanel;
      mode: AgentMode;
      setMode: (mode: AgentMode) => void;
      send: (text: string) => Promise<void>;
      capture: (options?: { width?: number; height?: number; views?: CameraPreset[] }) => Promise<PngCapture>;
      screenshot: () => Promise<void>;
      state: () => SceneState;
    };
  }
}

const MODE_TITLES: Record<AgentMode, string> = {
  mock: '规则解析，无需 API Key',
  llm: 'DeepSeek 多模态 function calling（可看图）',
  replay: '回放最近一次执行轨迹',
};

async function readToken(): Promise<string> {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get('token');
  if (fromUrl) {
    sessionStorage.setItem('scenepilot.token', fromUrl);
    params.delete('token');
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
    return fromUrl;
  }
  const stored = sessionStorage.getItem('scenepilot.token');
  if (stored) return stored;
  // Production deployments can serve a /config.json next to index.html so the
  // page keeps working from a clean URL (`/` instead of `/?token=...`).
  try {
    const response = await fetch('/config.json', { cache: 'no-store' });
    if (response.ok) {
      const body = (await response.json()) as unknown;
      const token =
        typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined;
      if (typeof token === 'string' && token.trim()) return token.trim();
    }
  } catch {
    // No deployment token file available (e.g. local dev): fall through.
  }
  return '';
}

async function boot(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) throw new Error('Missing #app root');
  const refs = buildLayout(root);
  const toastRoot = document.getElementById('toast-root');
  if (toastRoot) initToastRoot(toastRoot);

  const token = await readToken();
  const wsUrl = resolveBridgeUrl();
  let mode: AgentMode = 'mock';
  let llmAvailable = false;
  let replayAvailable = false;
  let helloApplied = false;
  let bridge: BridgeClient | null = null;
  let store: SceneStore | null = null;
  let sceneTree: SceneTree | null = null;

  const viewer = new Viewer({
    onStats: (stats) => updateStats(stats),
    onCameraChange: (pose) => {
      if (!store) return;
      void store.safeDispatch({
        type: 'setCameraPose',
        position: pose.position,
        target: pose.target,
        up: pose.up,
      });
    },
    onPick: (pick) => {
      void handlePick(pick);
    },
    onHover: (entityId) => {
      sceneTree?.setHoveredEntity(entityId);
    },
  });

  refs.loadingText.textContent = '正在加载模型与场数据…';
  let bundle: ModelBundle;
  try {
    const loaded = await loadModelBundle();
    bundle = loaded.bundle;
    refs.loadingText.textContent = '正在初始化 WebGL 渲染器…';
    await viewer.mount(refs.canvasHost, bundle);
  } catch (error) {
    refs.loading.classList.add('error');
    refs.loadingText.textContent = `场景加载失败：${error instanceof Error ? error.message : String(error)}`;
    refs.loading.querySelector('.spinner')?.remove();
    showToast('场景加载失败，请查看控制台', 'error');
    throw error;
  }

  const initialState = createInitialState({
    model: bundle.model,
    entities: bundle.entities.map((item) => item.entity),
    fields: bundle.fields,
  });
  store = new SceneStore(initialState, {
    onState: (next, previous) => viewer.applyState(next, previous),
  });
  const sceneStore = store;
  viewer.applyState(initialState, initialState);

  const modelChipText = document.getElementById('model-chip-text');
  if (modelChipText) {
    modelChipText.textContent = `${bundle.model.name} · ${formatNumber(bundle.model.triangleCount)} 面 · Z-up / m`;
  }

  const trace = new TracePanel(refs.traceHost);
  const tree = new SceneTree(refs.sceneTreeHost, sceneStore, {
    onHoverEntity: (entityId) => {
      viewer.setExternalHover(entityId);
    },
  });
  sceneTree = tree;
  const chat = new ChatPanel(refs.chatHost, {
    send: (text, requestedMode, history) => {
      if (!bridge) {
        return Promise.reject(
          new BridgeToolError({ code: 'BRIDGE_UNAVAILABLE', message: 'Bridge 尚未初始化' }),
        );
      }
      return bridge.chat(text, requestedMode, history);
    },
    getMode: () => mode,
    isConnected: () => bridge?.getStatus() === 'connected',
    onTaskStart: (text) => trace.beginTask(text),
    onTaskEnd: (reply) => {
      if (reply?.traceFile) {
        replayAvailable = true;
        applyModeAvailability();
      }
      if (reply) trace.finish(reply);
    },
  });
  chat.setMode(mode);
  new Toolbar(refs.toolbarHost, {
    setPreset: (preset) => {
      void applyPreset(preset);
    },
    fitAll: () => {
      void applyFitAll();
    },
    screenshot: () => {
      void screenshotDownload();
    },
  });

  sceneStore.subscribe((next) => {
    tree.render(next);
    updateLegend(next);
  });
  tree.render(initialState);
  updateLegend(initialState);

  const modeButtons = Array.from(
    refs.modeSwitch.querySelectorAll<HTMLButtonElement>('button[data-mode]'),
  );
  const applyModeAvailability = (): void => {
    modeButtons.forEach((button) => {
      const value = button.dataset.mode as AgentMode;
      const available = value === 'mock' || (value === 'llm' ? llmAvailable : replayAvailable);
      button.classList.toggle('unavailable', !available);
      button.title = available
        ? MODE_TITLES[value]
        : value === 'llm'
          ? 'DeepSeek 不可用：请在 .env 配置 DEEPSEEK_API_KEY 后重启'
          : 'Replay 不可用：先跑一次任务生成轨迹';
    });
  };

  const setMode = (next: AgentMode, notify = true): void => {
    if (next === 'llm' && !llmAvailable) {
      if (notify) showToast('DeepSeek 不可用：请在 .env 设置 DEEPSEEK_API_KEY 后重启 pnpm dev', 'warning');
      return;
    }
    if (next === 'replay' && !replayAvailable) {
      if (notify) showToast('Replay 暂无轨迹：先跑一次任务，再切换到 Replay', 'warning');
      return;
    }
    mode = next;
    localStorage.setItem('scenepilot.mode', next);
    chat.setMode(next);
    modeButtons.forEach((button) => button.classList.toggle('active', button.dataset.mode === next));
    if (notify) showToast(`已切换到 ${next === 'llm' ? 'DeepSeek' : next === 'replay' ? 'Replay' : 'Mock'} 模式`, 'info');
  };

  modeButtons.forEach((button) => {
    button.addEventListener('click', () => {
      setMode((button.dataset.mode as AgentMode) ?? 'mock');
    });
  });
  applyModeAvailability();
  setMode('mock', false);

  function updateStats(stats: ViewerStats): void {
    refs.statFps.textContent = String(stats.fps);
    refs.statFps.classList.toggle('warn', stats.fps < 30);
    refs.statDraw.textContent = String(stats.drawCalls);
    refs.statTri.textContent = formatNumber(stats.triangles);
  }

  function updateLegend(state: SceneState): void {
    const field = state.display.field;
    if (!field || !field.visible) {
      refs.legend.hidden = true;
      return;
    }
    const meta = state.fields[field.name];
    refs.legend.hidden = false;
    refs.legendField.textContent = field.name;
    const unit = meta?.unit && meta.unit !== '-' ? ` ${meta.unit}` : '';
    refs.legendRange.textContent = `${field.range[0]} … ${field.range[1]}${unit}`;
    refs.legendBar.style.background = colormapCss(field.colormap);
  }

  async function handlePick(pick: PickResult | null): Promise<void> {
    if (!pick) {
      await sceneStore.safeDispatch({ type: 'select', ids: [] });
      return;
    }
    await sceneStore.safeDispatch({ type: 'select', ids: [pick.entityId] });
    const current = sceneStore.getState();
    const field = current.display.field;
    if (field?.visible) {
      const probe = viewer.probe(pick.entityId, field.name, {
        x: pick.screenPoint[0],
        y: pick.screenPoint[1],
      });
      if (probe) {
        await sceneStore.safeDispatch({
          type: 'addProbe',
          entityId: probe.entityId,
          field: probe.field,
          world: probe.worldPoint,
          value: probe.value,
        });
        showToast(
          `${pick.entityName} · ${field.name} = ${probe.value.toFixed(3)}${probe.unit ? ` ${probe.unit}` : ''}`,
          'success',
        );
        return;
      }
    }
    showToast(`已选中 ${pick.entityName}`, 'info');
  }

  async function applyPreset(preset: CameraPreset): Promise<void> {
    try {
      await sceneStore.dispatch({ type: 'setCamera', preset, fitAll: true });
      await viewer.waitForCamera();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  async function applyFitAll(): Promise<void> {
    try {
      await sceneStore.dispatch({ type: 'setCamera', fitAll: true });
      await viewer.waitForCamera();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), 'error');
    }
  }

  async function screenshotDownload(): Promise<void> {
    try {
      const png = await viewer.capturePng({ width: 1920, height: 1080 });
      downloadDataUrl(`data:image/png;base64,${png.data}`, `scenepilot-${timestamp()}.png`);
      showToast('已导出 1920×1080 PNG', 'success');
    } catch (error) {
      showToast(`截图失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    }
  }

  function updateBridgeStatus(status: BridgeStatus, detail?: string): void {
    refs.bridgeStatus.dataset.status = status;
    const labels: Record<BridgeStatus, string> = {
      idle: '未连接',
      connecting: '连接中…',
      connected: 'Bridge 已连接',
      disconnected: '重连中…',
      replaced: '已被其他页面接管',
      error: '连接失败',
    };
    const session = bridge?.getHello()?.sessionId ?? '';
    refs.bridgeText.textContent =
      status === 'connected' && session
        ? `${detail ?? labels[status]} · 会话 ${session.slice(0, 6)}`
        : detail ?? labels[status];
    chat.setConnected(status === 'connected');
    if (status === 'connected') {
      refs.connectionCard.hidden = true;
    } else if (status === 'replaced') {
      showTakeoverCard(detail ?? '本页已被其他标签页接管');
    } else if (status === 'error' || status === 'idle') {
      if (status === 'error') showConnectionCard(detail ?? 'Bridge 连接失败');
    }
  }

  function showTakeoverCard(message: string): void {
    refs.connectionCard.hidden = false;
    refs.connectionCard.innerHTML = `
      <div class="connection-icon">⇄</div>
      <h3>会话已被其他页面接管</h3>
      <p>${escapeHtml(message)}</p>
      <p>每个页面都有独立会话，正常不会出现这个提示；若持续出现，说明服务端已达到会话数上限。本页已停止自动重连。</p>
      <button type="button" class="retry-connect">在本页重新接管</button>`;
    refs.connectionCard.querySelector('.retry-connect')?.addEventListener('click', () => {
      void connectBridge();
    });
  }

  function showConnectionCard(message: string): void {
    refs.connectionCard.hidden = false;
    refs.connectionCard.innerHTML = `
      <div class="connection-icon">⚠</div>
      <h3>Bridge 未连接</h3>
      <p>${escapeHtml(message)}</p>
      <ol>
        <li>确认终端里的 <code>pnpm dev</code> 仍在运行；</li>
        <li>使用终端打印的<b>带 token</b>地址打开页面；</li>
        <li>如端口被占用，检查 <code>SCENEPILOT_BRIDGE_PORT</code>。</li>
      </ol>
      <button type="button" class="retry-connect">重新连接</button>`;
    refs.connectionCard.querySelector('.retry-connect')?.addEventListener('click', () => {
      void connectBridge();
    });
  }

  function applyHello(hello: HelloAckPayload): void {
    llmAvailable = hello.modes.llm;
    replayAvailable = hello.modes.replay;
    applyModeAvailability();

    if (!helloApplied) {
      helloApplied = true;
      const preferred = localStorage.getItem('scenepilot.mode') as AgentMode | null;
      if (preferred === 'llm' && llmAvailable) setMode('llm', false);
      else if (preferred === 'replay' && replayAvailable) setMode('replay', false);
      else setMode('mock', false);
      if (llmAvailable) {
        chat.addNotice('DeepSeek 已就绪：可在顶栏切换 Mock / DeepSeek。', 'info');
      } else {
        chat.addNotice('未检测到 DEEPSEEK_API_KEY，当前可用 Mock 模式（离线、稳定、可复现）。', 'info');
      }
      if (hello.hints?.length) {
        for (const hint of hello.hints) chat.addNotice(hint, 'info');
      }
    }
  }

  async function connectBridge(): Promise<void> {
    if (!bridge) return;
    try {
      const hello = await bridge.connect();
      applyHello(hello);
      refs.connectionCard.hidden = true;
    } catch (error) {
      const message =
        error instanceof BridgeToolError
          ? `${error.toolError.code}: ${error.toolError.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      refs.bridgeStatus.dataset.status = 'error';
      refs.bridgeText.textContent = '连接失败';
      showConnectionCard(message);
    }
  }

  if (!token) {
    updateBridgeStatus('error', '缺少 token');
    showConnectionCard(
      '缺少 Bridge token。本地开发请打开终端打印的带 token 地址；线上部署请在站点根目录提供 /config.json。',
    );
  } else {
    bridge = new BridgeClient({
      token,
      url: wsUrl,
      onStatus: (status, detail) => updateBridgeStatus(status, detail),
      onAgentEvent: (event) => {
        chat.handleAgentEvent(event);
        trace.handleEvent(event);
      },
      onHello: (hello) => applyHello(hello),
    });
    bridge.registerSceneHandler(createSceneOps({ viewer, store: sceneStore }));
    void connectBridge();
  }

  window.__scenepilot = {
    ready: true,
    store: sceneStore,
    viewer,
    bridge,
    chat,
    trace,
    get mode() {
      return mode;
    },
    setMode,
    send: (text: string) => chat.submit(text),
    capture: (options) => viewer.capturePng(options ?? { width: 1280, height: 960 }),
    screenshot: screenshotDownload,
    state: () => sceneStore.getState(),
  };

  await nextFrames(2);
  refs.loading.classList.add('done');
  window.setTimeout(() => {
    refs.loading.hidden = true;
  }, 320);

  window.addEventListener('beforeunload', () => {
    bridge?.disconnect();
    viewer.dispose();
  });
}

boot().catch((error: unknown) => {
  console.error('[ScenePilot] boot failed', error);
  showToast(error instanceof Error ? error.message : String(error), 'error');
});
