export const DEV_BRIDGE_URL = 'ws://127.0.0.1:8765';

export interface BridgeUrlContext {
  /** window.location.search */
  search: string;
  /** import.meta.env.DEV */
  isDev: boolean;
  /** window.location.protocol, e.g. "https:" */
  protocol: string;
  /** window.location.host, e.g. "example.com" */
  host: string;
}

/**
 * Explicit `?ws=` wins. In dev the bridge runs on its own local port; in
 * production the page and `/ws` are served through the same reverse proxy, so
 * the browser uses the current origin (`wss:` under HTTPS).
 */
export function resolveBridgeUrlFor(context: BridgeUrlContext): string {
  const override = new URLSearchParams(context.search).get('ws');
  if (override) return override;
  if (context.isDev) return DEV_BRIDGE_URL;
  const scheme = context.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${context.host}/ws`;
}
