#!/usr/bin/env node
/**
 * Compliance gate (PRD §10 / ARCHITECTURE §14.3).
 * Scans source, config and docs for references to forbidden proprietary
 * frameworks, and for proprietary data file extensions. The two design docs
 * are intentionally exempt because they document the constraint itself.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const root = process.cwd();
const skipDirs = new Set([
  'node_modules',
  'dist',
  '.tmp',
  '.npm-cache',
  '.pnpm-store',
  '.git',
  'traces',
  'reports',
  'data',
  '.scenepilot-dev.json',
]);
const allowedFiles = new Set(['docs/PRD.md', 'docs/ARCHITECTURE.md']);
const skipFiles = new Set(['pnpm-lock.yaml', 'scripts/check-ip.mjs']);
const textExtensions = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.html',
  '.css',
  '.yaml',
  '.yml',
  '.txt',
  '.example',
  '.sh',
  '.ps1',
]);

const forbiddenText = [
  /flexcompute/i,
  /flow360/i,
  new RegExp(`\\b${'u'}vf\\b`, 'i'),
  /\.uvf\b/i,
  /\.manifest\b/i,
];

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    if (skipDirs.has(name)) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, files);
    } else {
      files.push(full);
    }
  }
  return files;
}

const hits = [];
for (const file of walk(root)) {
  const rel = relative(root, file).replaceAll('\\', '/');
  if (allowedFiles.has(rel) || skipFiles.has(rel)) continue;

  const lower = file.toLowerCase();
  if (lower.endsWith('.uvf') || lower.endsWith('.manifest')) {
    hits.push({ file: rel, line: 0, text: 'forbidden file extension' });
    continue;
  }

  const ext = extname(file).toLowerCase();
  const basename = relative(root, file);
  if (!textExtensions.has(ext) && !['LICENSE', 'NOTICE'].includes(basename)) continue;

  const content = readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (forbiddenText.some((pattern) => pattern.test(line))) {
      hits.push({ file: rel, line: index + 1, text: line.trim().slice(0, 160) });
    }
  });
}

if (hits.length > 0) {
  console.error('IP check FAILED: forbidden references found:');
  for (const hit of hits) {
    console.error(`  ${hit.file}:${hit.line}  ${hit.text}`);
  }
  process.exitCode = 1;
} else {
  console.log(`IP check: PASS (${allowedFiles.size} design docs exempt, forbidden file extensions checked)`);
}

void resolve;
