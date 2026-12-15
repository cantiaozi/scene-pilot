import {
  TOOL_TITLES,
  type AgentEvent,
  type ChatReply,
  type ToolImage,
} from '@scenepilot/protocol';
import { escapeHtml, formatDuration, formatNumber, truncateJson } from './dom.js';

interface TraceStep {
  step: number;
  tool: string;
  title: string;
  args?: unknown;
  result?: unknown;
  image?: ToolImage;
  durationMs?: number;
  ok?: boolean;
  revision?: number;
  status: 'running' | 'ok' | 'fail';
  verify?: string;
}

export class TracePanel {
  private readonly host: HTMLElement;
  private steps: TraceStep[] = [];
  private expanded = true;
  private taskLabel = '等待任务';
  private summary: ChatReply | null = null;

  constructor(host: HTMLElement) {
    this.host = host;
    this.host.innerHTML = `
      <div class="trace-head">
        <div class="trace-title">
          <span class="trace-caret">▾</span>
          <span>执行轨迹</span>
          <span class="trace-task" id="trace-task">等待任务</span>
        </div>
        <div class="trace-metrics" id="trace-metrics">每次工具调用都会记录耗时、入参与返回</div>
      </div>
      <div class="trace-body" id="trace-body">
        <div class="trace-empty">还没有执行记录。发送一条自然语言指令开始。</div>
      </div>
    `;
    const head = this.host.querySelector<HTMLElement>('.trace-head');
    head?.addEventListener('click', () => {
      this.expanded = !this.expanded;
      this.host.classList.toggle('collapsed', !this.expanded);
      const caret = this.host.querySelector<HTMLElement>('.trace-caret');
      if (caret) caret.textContent = this.expanded ? '▾' : '▸';
    });
  }

  beginTask(text: string): void {
    this.steps = [];
    this.summary = null;
    this.taskLabel = text.length > 48 ? `${text.slice(0, 48)}…` : text;
    this.expanded = true;
    this.host.classList.remove('collapsed');
    const caret = this.host.querySelector<HTMLElement>('.trace-caret');
    if (caret) caret.textContent = '▾';
    this.render();
  }

  handleEvent(event: AgentEvent): void {
    if (event.type === 'tool_start') {
      this.steps.push({
        step: event.step ?? this.steps.length + 1,
        tool: event.tool ?? 'unknown',
        title:
          TOOL_TITLES[event.tool as keyof typeof TOOL_TITLES] ??
          (event.tool === 'computer_use' ? '浏览器 computer-use' : ''),
        args: event.args,
        status: 'running',
      });
      this.render();
      return;
    }
    if (event.type === 'tool_end') {
      const step = this.steps.find((item) => item.step === event.step);
      if (!step) return;
      step.ok = event.ok ?? false;
      step.status = event.ok ? 'ok' : 'fail';
      step.durationMs = event.durationMs;
      step.result = event.result;
      step.image = event.image;
      step.revision = event.revision;
      this.render();
      return;
    }
    if (event.type === 'verify') {
      this.steps.push({
        step: event.step ?? this.steps.length + 1,
        tool: 'verify',
        title: '自检',
        status: event.ok === false ? 'fail' : 'ok',
        verify: event.message ?? '',
      });
      this.render();
      return;
    }
    if (event.type === 'done' || event.type === 'error') {
      if (event.message) this.taskLabel = event.message.slice(0, 60);
      this.render();
    }
  }

  finish(reply: ChatReply): void {
    this.summary = reply;
    this.render();
  }

  reset(): void {
    this.steps = [];
    this.summary = null;
    this.taskLabel = '等待任务';
    this.render();
  }

  private render(): void {
    const task = this.host.querySelector<HTMLElement>('#trace-task');
    if (task) task.textContent = this.taskLabel;

    const metrics = this.host.querySelector<HTMLElement>('#trace-metrics');
    if (metrics) {
      metrics.textContent = this.summary
        ? `${this.summary.steps} 步 · ${formatDuration(this.summary.durationMs)} · ${formatNumber(this.summary.tokens)} tokens · ${this.summary.llmCalls} 次 LLM`
        : '每次工具调用都会记录耗时、入参与返回';
    }

    const body = this.host.querySelector<HTMLElement>('#trace-body');
    if (!body) return;
    if (this.steps.length === 0) {
      body.innerHTML = '<div class="trace-empty">还没有执行记录。发送一条自然语言指令开始。</div>';
      return;
    }

    body.innerHTML = this.steps
      .map((step) => {
        const statusIcon = step.status === 'running' ? '<span class="mini-spinner"></span>' : step.status === 'ok' ? '✅' : '❌';
        const verify = step.verify ? `<div class="trace-verify">${escapeHtml(step.verify)}</div>` : '';
        const detail = step.verify
          ? ''
          : `<details class="trace-detail">
               <summary>入参 / 返回</summary>
               <div class="trace-payload">
                 <div><span class="payload-label">args</span><pre>${escapeHtml(truncateJson(step.args, 1600))}</pre></div>
                 <div><span class="payload-label">result</span><pre>${escapeHtml(truncateJson(step.result, 2400))}</pre></div>
                 ${step.image ? `<img class="trace-thumb" src="data:${step.image.mimeType};base64,${step.image.data}" alt="tool capture" />` : ''}
               </div>
             </details>`;
        return `<div class="trace-row ${step.status}">
            <div class="trace-row-main">
              <span class="trace-index">${step.tool === 'verify' ? '✓' : `#${step.step}`}</span>
              <span class="trace-icon">${statusIcon}</span>
              <span class="trace-tool">${escapeHtml(step.tool)}</span>
              <span class="trace-tool-title">${escapeHtml(step.title)}</span>
              ${step.revision !== undefined ? `<span class="trace-rev">r${step.revision}</span>` : ''}
              <span class="trace-duration">${formatDuration(step.durationMs)}</span>
            </div>
            ${verify}
            ${detail}
          </div>`;
      })
      .join('');
  }
}
