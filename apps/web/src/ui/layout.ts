export interface LayoutRefs {
  root: HTMLElement;
  topbar: HTMLElement;
  modelChip: HTMLElement;
  statFps: HTMLElement;
  statDraw: HTMLElement;
  statTri: HTMLElement;
  modeSwitch: HTMLElement;
  bridgeStatus: HTMLElement;
  bridgeText: HTMLElement;
  sceneTreeHost: HTMLElement;
  canvasHost: HTMLElement;
  chatHost: HTMLElement;
  traceHost: HTMLElement;
  toolbarHost: HTMLElement;
  legend: HTMLElement;
  legendField: HTMLElement;
  legendRange: HTMLElement;
  legendBar: HTMLElement;
  loading: HTMLElement;
  loadingText: HTMLElement;
  connectionCard: HTMLElement;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing layout element #${id}`);
  return element as T;
}

export function buildLayout(root: HTMLElement): LayoutRefs {
  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar" id="topbar">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32" width="28" height="28">
              <path d="M4 22 16 5l12 17-12 6z" fill="url(#g1)" opacity="0.92"/>
              <circle cx="16" cy="21" r="3.2" fill="#fb923c"/>
              <defs>
                <linearGradient id="g1" x1="4" y1="5" x2="28" y2="28">
                  <stop stop-color="#38bdf8"/><stop offset="1" stop-color="#6366f1"/>
                </linearGradient>
              </defs>
            </svg>
          </div>
          <div class="brand-copy">
            <div class="brand-name">ScenePilot</div>
            <div class="brand-sub">自然语言 3D 后处理工作台</div>
          </div>
        </div>

        <div class="model-chip" id="model-chip">
          <span class="chip-dot"></span>
          <span id="model-chip-text">加载模型中…</span>
        </div>

        <div class="top-stats">
          <span class="stat"><b id="stat-fps">–</b><i>FPS</i></span>
          <span class="stat"><b id="stat-draw">–</b><i>draw</i></span>
          <span class="stat"><b id="stat-tri">–</b><i>tri</i></span>
        </div>

        <div class="mode-switch" id="mode-switch" role="group" aria-label="运行模式">
          <button type="button" data-mode="mock" class="active" title="规则解析，无需 API Key">Mock</button>
          <button type="button" data-mode="llm" title="DeepSeek 多模态 function calling">DeepSeek</button>
          <button type="button" data-mode="replay" title="回放最近一次轨迹">Replay</button>
        </div>

        <div class="bridge-status" id="bridge-status">
          <span class="status-dot"></span>
          <span id="bridge-text">连接中…</span>
        </div>
      </header>

      <main class="workspace">
        <aside class="panel left-panel" id="scene-tree" aria-label="场景树"></aside>

        <section class="viewport" aria-label="3D 画布">
          <div class="canvas-host" id="canvas-host"></div>
          <div class="viewport-hint">左键旋转 · 滚轮缩放 · 右键平移 · 单击拾取</div>
          <div class="toolbar" id="toolbar"></div>
          <div class="legend" id="legend" hidden>
            <div class="legend-head">
              <span id="legend-field">—</span>
              <span id="legend-range">—</span>
            </div>
            <div class="legend-bar" id="legend-bar"></div>
          </div>
          <div class="loading" id="loading">
            <div class="spinner"></div>
            <div id="loading-text">正在准备合成算例…</div>
          </div>
          <div class="connection-card" id="connection-card" hidden></div>
        </section>

        <aside class="panel chat-panel" id="chat-panel" aria-label="对话面板"></aside>
      </main>

      <footer class="trace-panel" id="trace-panel"></footer>
    </div>
    <div class="toast-root" id="toast-root"></div>
  `;

  return {
    root,
    topbar: byId('topbar'),
    modelChip: byId('model-chip'),
    statFps: byId('stat-fps'),
    statDraw: byId('stat-draw'),
    statTri: byId('stat-tri'),
    modeSwitch: byId('mode-switch'),
    bridgeStatus: byId('bridge-status'),
    bridgeText: byId('bridge-text'),
    sceneTreeHost: byId('scene-tree'),
    canvasHost: byId('canvas-host'),
    chatHost: byId('chat-panel'),
    traceHost: byId('trace-panel'),
    toolbarHost: byId('toolbar'),
    legend: byId('legend'),
    legendField: byId('legend-field'),
    legendRange: byId('legend-range'),
    legendBar: byId('legend-bar'),
    loading: byId('loading'),
    loadingText: byId('loading-text'),
    connectionCard: byId('connection-card'),
  } as LayoutRefs;
}
