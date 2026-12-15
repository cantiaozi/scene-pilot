#!/usr/bin/env node
/**
 * Open ScenePilot in the dedicated, remote-debuggable Chrome/Edge window used
 * by browser-scoped computer-use. Run this when the controlled window was
 * closed while `pnpm dev` is still running:
 *
 *   pnpm cua:browser
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const devFile = join(root, '.scenepilot-dev.json');

function envValue(key) {
  const envFile = join(root, '.env');
  if (!existsSync(envFile)) return undefined;
  const line = readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${key}=`));
  if (!line) return undefined;
  return line.slice(key.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
}

const cuaEnabled = (process.env.SCENEPILOT_CUA ?? envValue('SCENEPILOT_CUA') ?? '').trim() || '1';
if (cuaEnabled === '0') {
  console.error('SCENEPILOT_CUA=0，browser computer-use 已关闭。');
  process.exit(1);
}

if (!existsSync(devFile)) {
  console.error('缺少 .scenepilot-dev.json：请先运行 pnpm dev。');
  process.exit(1);
}
const info = JSON.parse(readFileSync(devFile, 'utf8'));
if (!info?.url) {
  console.error('.scenepilot-dev.json 中没有 URL：请重启 pnpm dev。');
  process.exit(1);
}

const configuredCdp = (process.env.SCENEPILOT_CDP_URL ?? envValue('SCENEPILOT_CDP_URL') ?? '').trim();
const port =
  (process.env.SCENEPILOT_CDP_PORT ?? envValue('SCENEPILOT_CDP_PORT') ?? '').trim() || '9222';
const cdpUrl = (configuredCdp || `http://127.0.0.1:${port}`).replace(/\/$/, '');

async function cdpReady() {
  try {
    const response = await fetch(`${cdpUrl}/json/version`);
    return response.ok;
  } catch {
    return false;
  }
}

async function openInExisting() {
  try {
    const response = await fetch(`${cdpUrl}/json/new?${encodeURIComponent(info.url)}`, {
      method: 'PUT',
    });
    return response.ok;
  } catch {
    return false;
  }
}

function findChrome() {
  if (process.platform === 'win32') {
    const candidates = [
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ];
    return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
  }
  if (process.platform === 'darwin') {
    return (
      [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ].find((candidate) => existsSync(candidate)) ?? null
    );
  }
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim().split(/\r?\n/)[0];
  }
  return null;
}

if (await cdpReady()) {
  if (await openInExisting()) {
    console.log(`已在可控 Chrome 中打开：${cdpUrl}`);
    console.log('请切换到新标签页；普通 Chrome 标签页不受 computer_use 控制。');
    process.exit(0);
  }
  console.error(`CDP ${cdpUrl} 可用，但无法创建新标签页。请手动在该浏览器中打开：${info.url}`);
  process.exit(1);
}

if (configuredCdp) {
  console.error(`SCENEPILOT_CDP_URL=${cdpUrl} 不可用；请检查远程调试浏览器或取消该变量后重试。`);
  process.exit(1);
}

const chrome = findChrome();
if (!chrome) {
  console.error('未找到 Chrome/Edge；请手动用 --remote-debugging-port 启动浏览器后设置 SCENEPILOT_CDP_URL。');
  process.exit(1);
}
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
    `--app=${info.url}`,
  ],
  { detached: true, stdio: 'ignore' },
);
child.unref();

for (let i = 0; i < 40; i += 1) {
  if (await cdpReady()) {
    console.log(`已启动可控 Chrome（CDP ${cdpUrl}）。`);
    console.log('请使用这个新窗口里的 ScenePilot 页面；普通 Chrome 标签页不受 computer_use 控制。');
    process.exit(0);
  }
  await delay(250);
}
console.error('Chrome 已启动，但远程调试端口未就绪。请检查 Chrome 是否被沙箱/策略限制。');
process.exit(1);
