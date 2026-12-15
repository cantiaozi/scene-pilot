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
import { existsSync, readFileSync, unlinkSync, watch } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const devFile = join(root, '.scenepilot-dev.json');
const children = new Set();
const watchers = [];
let serverProcess = null;
let restartTimer = null;
let shuttingDown = false;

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

  const platform = process.platform;
  if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', info.url], { stdio: 'ignore', detached: true }).unref();
  } else if (platform === 'darwin') {
    spawn('open', [info.url], { stdio: 'ignore', detached: true }).unref();
  } else {
    spawn('xdg-open', [info.url], { stdio: 'ignore', detached: true }).unref();
  }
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
