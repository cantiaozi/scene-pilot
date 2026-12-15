#!/usr/bin/env node
/**
 * One-command dev launcher (PRD G5):
 *   build libs -> tsc watch -> vite dev server -> bridge/agent server -> open browser
 *
 * Children use inherited stdio so this works in restricted environments that
 * block piped child processes, and the bridge advertises its tokenized URL via
 * .scenepilot-dev.json instead of stdout parsing.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, watch } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const devFile = join(root, '.scenepilot-dev.json');
const children = new Set();
const watchers = [];
let serverProcess = null;
let restartTimer = null;
let shuttingDown = false;

// Keep the launcher and the MCP server on the same CDP configuration when the
// user sets it in .env (the server's loadDotEnv runs in a separate process).
function loadCuaEnv() {
  const envFile = join(root, '.env');
  if (!existsSync(envFile)) return;
  const keys = new Set(['SCENEPILOT_CUA', 'SCENEPILOT_CDP_PORT', 'SCENEPILOT_CDP_URL']);
  for (const rawLine of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    if (!keys.has(key) || process.env[key] !== undefined) continue;
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
loadCuaEnv();

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: options.env ?? process.env,
    shell: options.shell ?? false,
  });
  children.add(child);
  child.on('exit', (code) => {
    children.delete(child);
    if (!shuttingDown && code && code !== 0) {
      console.error(`[dev] child exited with code ${code}: ${command} ${args.join(' ')}`);
    }
  });
  return child;
}

function startServer() {
  if (shuttingDown) return;
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch {
      // ignore
    }
  }
  serverProcess = start('node', ['apps/mcp-server/dist/index.js', '--dev'], {
    // Stable local token so tsc-watch restarts do not invalidate an open page.
    env: {
      ...process.env,
      SCENEPILOT_TOKEN: process.env.SCENEPILOT_TOKEN || 'scenepilot-dev-token',
    },
  });
}

function scheduleServerRestart() {
  if (shuttingDown) return;
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    console.log('[dev] server files changed, restarting bridge…');
    startServer();
  }, 400);
}

function stopAll(signal = 'SIGTERM') {
  if (shuttingDown) return;
  shuttingDown = true;
  if (restartTimer) clearTimeout(restartTimer);
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // ignore
    }
  }
  for (const child of children) {
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
  }
  setTimeout(() => process.exit(0), 300).unref();
}

async function openWhenReady() {
  if (process.env.SCENEPILOT_NO_OPEN === '1') return;
  let info = null;
  for (let i = 0; i < 80; i += 1) {
    if (existsSync(devFile)) {
      try {
        info = JSON.parse(readFileSync(devFile, 'utf8'));
        break;
      } catch {
        // still being written
      }
    }
    await delay(250);
  }
  if (!info?.url) {
    console.error('[dev] could not read bridge URL; open the terminal-printed URL manually');
    return;
  }
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch('http://127.0.0.1:5173', { method: 'GET' });
      if (response.ok) break;
    } catch {
      // vite still starting
    }
    await delay(250);
  }
  console.log(`\n  ScenePilot ready → ${info.url}\n`);
  if (await openCuaBrowser(info.url)) return;

  const platform = process.platform;
  if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', info.url], { stdio: 'ignore', detached: true }).unref();
  } else if (platform === 'darwin') {
    spawn('open', [info.url], { stdio: 'ignore', detached: true }).unref();
  } else {
    spawn('xdg-open', [info.url], { stdio: 'ignore', detached: true }).unref();
  }
}

function cdpUrl() {
  return (
    process.env.SCENEPILOT_CDP_URL?.trim() ||
    `http://127.0.0.1:${process.env.SCENEPILOT_CDP_PORT?.trim() || '9222'}`
  ).replace(/\/$/, '');
}

async function cdpReady() {
  try {
    const response = await fetch(`${cdpUrl()}/json/version`, { method: 'GET' });
    return response.ok;
  } catch {
    return false;
  }
}

function findChrome() {
  const platform = process.platform;
  if (platform === 'win32') {
    const candidates = [
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ];
    return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
  }
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

async function openTargetInCdpBrowser(url) {
  try {
    const response = await fetch(`${cdpUrl()}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Browser-scoped computer-use needs Chrome's remote debugging port. Prefer an
 * already-running controllable browser; otherwise launch an isolated Chrome
 * window (own profile, app mode) so the user's normal browser is untouched.
 */
async function openCuaBrowser(url) {
  if (process.env.SCENEPILOT_CUA === '0') return false;
  if (await cdpReady()) {
    if (await openTargetInCdpBrowser(url)) {
      console.log(`  computer-use: 已连接到 Chrome CDP ${cdpUrl()}`);
      return true;
    }
  }
  if (process.env.SCENEPILOT_CDP_URL?.trim()) {
    console.warn(`[dev] SCENEPILOT_CDP_URL=${cdpUrl()} 不可用，回退到普通浏览器（computer_use 不可用）`);
    return false;
  }
  const chrome = findChrome();
  if (!chrome) {
    console.warn('[dev] 未找到 Chrome/Edge；回退到普通浏览器（computer_use 不可用）');
    return false;
  }
  const port = process.env.SCENEPILOT_CDP_PORT?.trim() || '9222';
  const profile = join(root, '.tmp', 'cua-chrome-profile');
  mkdirSync(profile, { recursive: true });
  const child = spawn(
    chrome,
    [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1600,1000',
      `--app=${url}`,
    ],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
  for (let i = 0; i < 40; i += 1) {
    if (await cdpReady()) {
      console.log(`  computer-use: 已启动可被控制的 Chrome（CDP ${cdpUrl()}）`);
      return true;
    }
    await delay(250);
  }
  console.warn('[dev] Chrome 远程调试端口未就绪；页面已打开，但 computer_use 可能不可用');
  return true;
}

console.log('  ScenePilot · building workspace libraries...');
if (existsSync(devFile)) {
  try {
    unlinkSync(devFile);
  } catch {
    // ignore stale file
  }
}
const build = spawnSync('pnpm', ['build:libs'], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
  shell: process.platform === 'win32',
});
if (build.status !== 0) {
  console.error('[dev] build failed');
  process.exit(build.status ?? 1);
}

console.log('  ScenePilot · starting tsc watch + Vite + bridge\n');
start('pnpm', ['exec', 'tsc', '-b', 'packages/protocol', 'packages/viewer', 'apps/mcp-server', '--watch', '--preserveWatchOutput'], {
  shell: process.platform === 'win32',
});
startServer();
start('pnpm', ['--filter', '@scenepilot/web', 'dev'], { shell: process.platform === 'win32' });

for (const dir of [join(root, 'apps/mcp-server/dist'), join(root, 'packages/protocol/dist')]) {
  try {
    watchers.push(watch(dir, { recursive: true }, scheduleServerRestart));
  } catch {
    // tsc watch still rebuilds; restart manually if fs.watch is unavailable
  }
}

void openWhenReady();

process.on('SIGINT', () => stopAll('SIGINT'));
process.on('SIGTERM', () => stopAll('SIGTERM'));
process.on('exit', () => {
  for (const watcher of watchers) watcher.close();
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
});
