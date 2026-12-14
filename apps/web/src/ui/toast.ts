import { h } from './dom.js';

let root: HTMLElement | null = null;

export function initToastRoot(element: HTMLElement): void {
  root = element;
}

export function showToast(message: string, kind: 'info' | 'success' | 'warning' | 'error' = 'info'): void {
  if (!root) return;
  const toast = h('div', `toast toast-${kind}`);
  const dot = h('span', 'toast-dot');
  const text = h('span', 'toast-text', message);
  toast.append(dot, text);
  root.appendChild(toast);
  window.setTimeout(() => {
    toast.classList.add('toast-out');
    window.setTimeout(() => toast.remove(), 220);
  }, kind === 'error' ? 6500 : 3800);
}
