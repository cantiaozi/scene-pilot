import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DeepSeekConfig {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

export interface ComputerUseConfig {
  enabled: boolean;
  showCursor: boolean;
}

export interface ServerConfig {
  projectRoot: string;
  /** Interface the WebSocket Bridge binds to. Keep 127.0.0.1 behind a reverse proxy. */
  bridgeHost: string;
  bridgePort: number;
  /** Max simultaneously connected browser pages (one session per page). */
  maxSessions: number;
  token: string;
  webUrl: string;
  tracesDir: string;
  reportsDir: string;
  deepseek: DeepSeekConfig;
  computerUse: ComputerUseConfig;
  dev: boolean;
}

function walkUp(start: string, predicate: (dir: string) => boolean, maxDepth = 8): string | null {
  let current = resolve(start);
  for (let i = 0; i < maxDepth; i += 1) {
    if (predicate(current)) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function findProjectRoot(): string {
  const candidates = [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const candidate of candidates) {
    const found = walkUp(candidate, (dir) => existsSync(join(dir, 'pnpm-workspace.yaml')));
    if (found) return found;
  }
  return process.cwd();
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function loadDotEnv(root: string): void {
  const path = join(root, '.env');
  if (!existsSync(path)) return;
  const content = readFileSync(path, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    const value = unquote(line.slice(equals + 1).trim());
    if (!(key in process.env)) process.env[key] = value;
  }
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

export interface LoadConfigOptions {
  dev?: boolean;
  port?: number;
  token?: string;
  projectRoot?: string;
}

export function loadConfig(options: LoadConfigOptions = {}): ServerConfig {
  const projectRoot = options.projectRoot ?? findProjectRoot();
  loadDotEnv(projectRoot);

  const tracesDir = resolve(process.env.SCENEPILOT_TRACES_DIR ?? join(projectRoot, 'traces'));
  const reportsDir = resolve(process.env.SCENEPILOT_REPORTS_DIR ?? join(projectRoot, 'reports'));
  mkdirSync(tracesDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  const token =
    options.token?.trim() ||
    process.env.SCENEPILOT_TOKEN?.trim() ||
    randomUUID().replaceAll('-', '');

  return {
    projectRoot,
    bridgeHost: process.env.SCENEPILOT_BRIDGE_HOST?.trim() || '127.0.0.1',
    bridgePort: options.port ?? intEnv('SCENEPILOT_BRIDGE_PORT', 8765),
    maxSessions: Math.max(1, intEnv('SCENEPILOT_MAX_SESSIONS', 16)),
    token,
    webUrl: process.env.SCENEPILOT_WEB_URL ?? 'http://localhost:5173',
    tracesDir,
    reportsDir,
    deepseek: {
      apiKey: process.env.DEEPSEEK_API_KEY?.trim() || null,
      baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com',
      // deepseek-flash is the current Flash id and the only DeepSeek model with
      // image input (deepseek-v4-pro is text-only). deepseek-chat is a retired
      // alias kept alive only by the provider's fuzzy routing.
      model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
      timeoutMs: Number.parseInt(process.env.DEEPSEEK_TIMEOUT_MS ?? '60000', 10),
    },
    computerUse: {
      enabled: process.env.SCENEPILOT_CUA !== '0',
      showCursor: process.env.SCENEPILOT_CUA_CURSOR !== '0',
    },
    dev: options.dev ?? false,
  };
}

export function bridgeUrlHint(config: ServerConfig): string {
  const base = `${config.webUrl.replace(/\/$/, '')}/?token=${encodeURIComponent(config.token)}`;
  if (config.bridgePort === 8765) return base;
  return `${base}&ws=${encodeURIComponent(`ws://127.0.0.1:${config.bridgePort}`)}`;
}
