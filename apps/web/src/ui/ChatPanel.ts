import {
  TOOL_TITLES,
  type AgentEvent,
  type AgentMode,
  type ChatHistoryTurn,
  type ChatReply,
  type ToolImage,
} from '@scenepilot/protocol';
import { BridgeToolError } from '../bridge/client.js';
import {
  escapeHtml,
  formatDuration,
  formatNumber,
  scrollToBottom,
  truncateJson,
} from './dom.js';
import { showToast } from './toast.js';

export interface ChatPanelOptions {
  send: (text: string, mode: AgentMode, history: ChatHistoryTurn[]) => Promise<ChatReply>;
  getMode: () => AgentMode;
  isConnected: () => boolean;
  onTaskStart?: (text: string) => void;
  onTaskEnd?: (reply: ChatReply | null, error?: unknown) => void;
}

interface ToolCardRefs {
  root: HTMLDetailsElement;
  status: HTMLElement;
  body: HTMLElement;
  result?: HTMLElement;
  image?: HTMLImageElement;
}

const SUGGESTIONS = [
  '看压力系数，turbo 色带，范围 -1 到 1，出三视图',
  '只看机身，隐藏机翼，左前 45 度，出图',
  'y=0 切一刀，加流线',
  '这个模型有几个实体？有哪些场？',
];

const MAX_HISTORY_MESSAGES = 12;

const MODE_LABEL: Record<AgentMode, string> = {
  mock: 'Mock',
  llm: 'DeepSeek',
  replay: 'Replay',
};

const EXTRA_TOOL_TITLES: Record<string, string> = {
  computer_use: '浏览器 computer-use',
};

export class ChatPanel {
  private readonly options: ChatPanelOptions;
  private readonly messagesEl: HTMLElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly modeChip: HTMLElement;
  private readonly suggestionsEl: HTMLElement;
  private thinking: HTMLElement | null = null;
  private thinkingText: HTMLElement | null = null;
  private currentAssistantBody: HTMLElement | null = null;
  private lastAssistantText = '';
  private toolCards = new Map<number, ToolCardRefs>();
  private busy = false;
  private connected = false;
  private history: ChatHistoryTurn[] = [];
  private currentUserText: string | null = null;

  constructor(host: HTMLElement, options: ChatPanelOptions) {
    this.options = options;
    host.innerHTML = `
      <div class="panel-head chat-head">
        <div>
          <h2>对话</h2>
          <p>一句话完成 3D 后处理</p>
        </div>
        <span class="mode-chip" id="chat-mode">Mock</span>
      </div>
      <div class="chat-messages" id="chat-messages"></div>
      <div class="suggestion-row" id="suggestions"></div>
      <form class="chat-composer">
        <textarea rows="2" placeholder="例如：看压力系数，turbo 色带，范围 -1 到 1，y=0 切一刀，出三视图"></textarea>
        <div class="composer-row">
          <span class="composer-hint">Enter 发送 · Shift+Enter 换行</span>
          <button type="submit" class="send-btn">发送</button>
        </div>
      </form>
    `;
    this.messagesEl = host.querySelector('#chat-messages') as HTMLElement;
    this.textarea = host.querySelector('textarea') as HTMLTextAreaElement;
    this.sendButton = host.querySelector('.send-btn') as HTMLButtonElement;
    this.modeChip = host.querySelector('#chat-mode') as HTMLElement;
    this.suggestionsEl = host.querySelector('#suggestions') as HTMLElement;

    this.suggestionsEl.innerHTML = SUGGESTIONS.map(
      (text) => `<button type="button" class="suggestion" data-suggestion="${escapeHtml(text)}">${escapeHtml(text)}</button>`,
    ).join('');
    this.suggestionsEl.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const button = target.closest<HTMLElement>('[data-suggestion]');
      if (!button) return;
      void this.submit(button.dataset.suggestion ?? '');
    });

    host.querySelector('form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    this.textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void this.submit();
      }
    });

    this.addWelcome();
    this.setConnected(false);
  }

  setMode(mode: AgentMode): void {
    this.modeChip.textContent = MODE_LABEL[mode];
    this.modeChip.dataset.mode = mode;
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.textarea.disabled = !connected;
    this.sendButton.disabled = !connected || this.busy;
    this.textarea.placeholder = connected
      ? '例如：看压力系数，turbo 色带，范围 -1 到 1，y=0 切一刀，出三视图'
      : 'Bridge 未连接：请用终端打印的带 token 链接打开页面';
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.sendButton.disabled = busy || !this.connected;
    this.sendButton.textContent = busy ? '执行中…' : '发送';
    this.textarea.disabled = busy || !this.connected;
  }

  private addWelcome(): void {
    const bubble = document.createElement('div');
    bubble.className = 'msg assistant welcome';
    bubble.innerHTML = `
      <div class="msg-author">ScenePilot <span class="author-tag">Agent</span></div>
      <div class="msg-body">
        我是 ScenePilot。你只需要描述结果，我会先读场景、再逐步调用工具，并回传每一步的截图。
        <div class="welcome-points">
          <span>🛰️ 先查后改，不编造 ID</span>
          <span>🧊 场云图 / 剖切 / 流线 / 三视图</span>
          <span>🧾 每一步都有执行轨迹</span>
        </div>
        <div class="welcome-note">默认 Mock 模式无需 API Key；在 <code>.env</code> 配置 <code>DEEPSEEK_API_KEY</code> 后可切换 DeepSeek（<code>deepseek-flash</code>，支持看图自检）。</div>
      </div>`;
    this.messagesEl.appendChild(bubble);
  }

  addNotice(text: string, kind: 'info' | 'warning' | 'error' = 'info'): void {
    const note = document.createElement('div');
    note.className = `chat-notice ${kind}`;
    note.textContent = text;
    this.messagesEl.appendChild(note);
    this.scroll();
  }

  async submit(textArg?: string): Promise<void> {
    const text = (textArg ?? this.textarea.value).trim();
    if (!text || this.busy) return;
    if (!this.options.isConnected()) {
      showToast('Bridge 未连接：请用终端打印的带 token 链接打开页面', 'error');
      return;
    }

    const history = this.history.slice();
    this.addUserMessage(text);
    this.textarea.value = '';
    this.setBusy(true);
    this.currentUserText = text;
    this.lastAssistantText = '';
    this.currentAssistantBody = null;
    this.toolCards.clear();
    this.createThinking('解析意图…');
    this.options.onTaskStart?.(text);

    try {
      const reply = await this.options.send(text, this.options.getMode(), history);
      this.finishTask(reply);
    } catch (error) {
      this.failTask(error);
    } finally {
      this.setBusy(false);
      this.scroll();
    }
  }

  handleAgentEvent(event: AgentEvent): void {
    switch (event.type) {
      case 'status':
        this.setThinking(event.message ?? '执行中…');
        break;
      case 'assistant':
        if (event.message && event.message.trim()) {
          this.addAssistantMessage(event.message.trim());
          this.setThinking('继续执行…');
        }
        break;
      case 'tool_start':
        this.setThinking(`正在执行 ${event.tool ?? 'tool'}…`);
        this.createToolCard(event);
        break;
      case 'tool_end':
        this.updateToolCard(event);
        this.setThinking('观察返回结果…');
        break;
      case 'verify':
        this.addVerify(event);
        break;
      case 'done':
        this.setThinking('整理结论…');
        break;
      case 'error':
        if (event.message) this.addNotice(event.message, 'error');
        break;
      default:
        break;
    }
    this.scroll();
  }

  private addUserMessage(text: string): void {
    const bubble = document.createElement('div');
    bubble.className = 'msg user';
    bubble.innerHTML = `
      <div class="msg-author">你</div>
      <div class="msg-body">${escapeHtml(text).replaceAll('\n', '<br>')}</div>`;
    this.messagesEl.appendChild(bubble);
    this.scroll();
  }

  private addAssistantMessage(text: string, kind: 'normal' | 'warning' | 'error' = 'normal'): void {
    const bubble = document.createElement('div');
    bubble.className = `msg assistant ${kind === 'normal' ? '' : kind}`;
    const body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    bubble.innerHTML = `<div class="msg-author">ScenePilot <span class="author-tag">Agent</span></div>`;
    bubble.appendChild(body);
    this.messagesEl.appendChild(bubble);
    this.currentAssistantBody = body;
    this.lastAssistantText = text;
    this.scroll();
  }

  private createThinking(text: string): void {
    this.removeThinking();
    const thinking = document.createElement('div');
    thinking.className = 'msg assistant thinking';
    thinking.innerHTML = `
      <div class="msg-author">ScenePilot <span class="author-tag">Agent</span></div>
      <div class="thinking-line"><span class="thinking-dots"><i></i><i></i><i></i></span><span class="thinking-text"></span></div>`;
    this.messagesEl.appendChild(thinking);
    this.thinking = thinking;
    this.thinkingText = thinking.querySelector('.thinking-text');
    this.setThinking(text);
    this.scroll();
  }

  private setThinking(text: string): void {
    if (this.thinkingText) this.thinkingText.textContent = text;
  }

  private removeThinking(): void {
    this.thinking?.remove();
    this.thinking = null;
    this.thinkingText = null;
  }

  private createToolCard(event: AgentEvent): void {
    const details = document.createElement('details');
    details.className = 'tool-card running';
    const title =
      TOOL_TITLES[event.tool as keyof typeof TOOL_TITLES] ?? EXTRA_TOOL_TITLES[event.tool ?? ''] ?? '';
    details.innerHTML = `
      <summary>
        <span class="tool-index">#${event.step ?? '·'}</span>
        <span class="tool-name">${escapeHtml(event.tool ?? 'tool')}</span>
        <span class="tool-title">${escapeHtml(title)}</span>
        <span class="tool-status"><span class="mini-spinner"></span></span>
      </summary>
      <div class="tool-body">
        <div class="tool-section">
          <span class="tool-label">入参</span>
          <pre>${escapeHtml(truncateJson(event.args, 1200))}</pre>
        </div>
      </div>`;
    if (this.thinking) this.messagesEl.insertBefore(details, this.thinking);
    else this.messagesEl.appendChild(details);
    this.toolCards.set(event.step ?? this.toolCards.size + 1, {
      root: details,
      status: details.querySelector('.tool-status') as HTMLElement,
      body: details.querySelector('.tool-body') as HTMLElement,
    });
    this.scroll();
  }

  private updateToolCard(event: AgentEvent): void {
    const key = event.step ?? this.toolCards.size;
    const card = this.toolCards.get(key);
    if (!card) return;
    card.root.classList.remove('running');
    card.root.classList.add(event.ok ? 'ok' : 'fail');
    card.status.innerHTML = `${event.ok ? '<span class="tool-ok">✅</span>' : '<span class="tool-fail">❌</span>'} <span class="tool-duration">${formatDuration(event.durationMs)}</span>`;
    const result = document.createElement('div');
    result.className = 'tool-section';
    result.innerHTML = `<span class="tool-label">返回${event.revision !== undefined ? ` · r${event.revision}` : ''}</span><pre>${escapeHtml(
      truncateJson(event.result, 1800),
    )}</pre>`;
    card.body.appendChild(result);
    if (event.image) {
      card.body.appendChild(this.makeThumbnail(event.image));
    }
    this.scroll();
  }

  private makeThumbnail(image: ToolImage): HTMLAnchorElement {
    const link = document.createElement('a');
    link.className = 'tool-thumb-link';
    link.href = `data:${image.mimeType};base64,${image.data}`;
    link.download = `scenepilot-${Date.now()}.png`;
    link.title = `${image.width}×${image.height} · 点击下载`;
    const img = document.createElement('img');
    img.className = 'tool-thumb';
    img.loading = 'lazy';
    img.alt = '操作后截图';
    img.src = `data:${image.mimeType};base64,${image.data}`;
    link.appendChild(img);
    return link;
  }

  private addVerify(event: AgentEvent): void {
    const line = document.createElement('div');
    line.className = `verify-line ${event.ok === false ? 'fail' : 'ok'}`;
    line.textContent = `${event.ok === false ? '⚠️ 自检未通过' : '✅ 自检通过'}${event.message ? ` · ${event.message}` : ''}`;
    if (this.thinking) this.messagesEl.insertBefore(line, this.thinking);
    else this.messagesEl.appendChild(line);
  }

  private finishTask(reply: ChatReply): void {
    this.removeThinking();
    const summary = reply.summary.trim();
    if (summary && summary !== this.lastAssistantText) {
      this.addAssistantMessage(
        summary,
        reply.status === 'clarify' ? 'warning' : reply.status === 'error' ? 'error' : 'normal',
      );
    } else if (!summary && !this.lastAssistantText) {
      this.addAssistantMessage(reply.status === 'done' ? '已完成。' : '任务结束。');
    }

    if (this.currentAssistantBody) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `${formatDuration(reply.durationMs)} · ${reply.steps} 步 · ${formatNumber(reply.tokens)} tokens`;
      if (reply.traceFile) meta.title = `轨迹：${reply.traceFile}`;
      this.currentAssistantBody.appendChild(meta);
    }

    if (reply.status === 'clarify') {
      this.addNotice('需要澄清：请补充更明确的实体或字段。', 'warning');
    } else if (reply.status === 'aborted') {
      this.addNotice(reply.error?.hint ?? '任务已中止，请缩小范围后重试。', 'warning');
    } else if (reply.status === 'error') {
      this.addNotice(reply.error?.hint ?? reply.error?.message ?? '任务失败', 'error');
    }

    this.rememberTurn(summary || this.lastAssistantText || '任务结束。');
    this.options.onTaskEnd?.(reply);
    this.scroll();
  }

  private failTask(error: unknown): void {
    this.removeThinking();
    let code = 'INTERNAL';
    let message = error instanceof Error ? error.message : String(error);
    let hint: string | undefined;
    if (error instanceof BridgeToolError) {
      code = error.toolError.code;
      message = error.toolError.message;
      hint = error.toolError.hint;
    }
    this.addAssistantMessage(`执行失败（${code}）：${message}`, 'error');
    if (hint) this.addNotice(hint, 'warning');
    showToast(`${code}: ${message}`, 'error');
    this.rememberTurn(`执行失败（${code}）：${message}`);
    this.options.onTaskEnd?.(null, error);
  }

  /** Record the completed turn; only user text and final assistant summary are kept. */
  private rememberTurn(assistantText: string): void {
    const userText = this.currentUserText;
    this.currentUserText = null;
    if (!userText) return;
    this.history.push(
      { role: 'user', content: userText },
      { role: 'assistant', content: assistantText.trim() || '任务结束。' },
    );
    if (this.history.length > MAX_HISTORY_MESSAGES) {
      this.history = this.history.slice(-MAX_HISTORY_MESSAGES);
    }
    while (this.history.length > 0 && this.history[0].role === 'assistant') {
      this.history.shift();
    }
  }

  private scroll(): void {
    scrollToBottom(this.messagesEl);
  }
}
