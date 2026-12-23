#!/usr/bin/env node
/**
 * Architecture dependency checks (ARCHITECTURE §2.3 / AD-05) and tool-name
 * validation (ADR-07). Deliberately dependency-free so it can run before build.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = process.cwd();
const failures = [];
const passes = [];

function walk(dir, files = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return files;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, files);
    else if (full.endsWith('.ts')) files.push(full);
  }
  return files;
}

function importsOf(file) {
  const source = readFileSync(file, 'utf8');
  const specifiers = [];
  const regex = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = regex.exec(source)) !== null) {
    specifiers.push(match[1] ?? match[2]);
  }
  return specifiers;
}

function checkImports(dir, rule, label) {
  const files = walk(join(root, dir));
  let count = 0;
  for (const file of files) {
    count += 1;
    for (const specifier of importsOf(file)) {
      const violation = rule(specifier);
      if (violation) {
        failures.push(`${relative(root, file)} imports "${specifier}" (${violation})`);
      }
    }
  }
  passes.push(`${label}: ${count} files checked`);
}

checkImports(
  'packages/protocol/src',
  (specifier) => {
    if (specifier.startsWith('node:')) return 'protocol must be runtime-agnostic';
    if (['three', 'vue', 'react'].includes(specifier)) return 'protocol must not depend on renderers/frameworks';
    if (specifier.includes('@scenepilot/viewer')) return 'protocol must not depend on viewer';
    if (specifier.includes('apps/')) return 'protocol must not depend on apps';
    return null;
  },
  'protocol layering',
);

checkImports(
  'packages/viewer/src',
  (specifier) => {
    if (specifier.startsWith('node:')) return 'viewer must run in the browser';
    if (specifier.includes('apps/')) return 'viewer must not depend on apps';
    if (specifier.includes('@scenepilot/mcp-server')) return 'viewer must not depend on the server';
    return null;
  },
  'viewer layering',
);

checkImports(
  'apps/mcp-server/src',
  (specifier) => {
    if (['three', '@scenepilot/viewer'].includes(specifier) || specifier.includes('@scenepilot/viewer')) {
      return 'MCP server must not know three.js';
    }
    if (specifier.includes('apps/web')) return 'MCP server must not depend on the web app';
    return null;
  },
  'mcp-server layering',
);

checkImports(
  'apps/web/src',
  (specifier) => {
    if (specifier.includes('@scenepilot/mcp-server')) return 'web must talk to the server only through the Bridge';
    if (specifier.includes('apps/mcp-server')) return 'web must not import server source';
    return null;
  },
  'web layering',
);

const protocolPkg = JSON.parse(readFileSync(join(root, 'packages/protocol/package.json'), 'utf8'));
if (protocolPkg.dependencies && Object.keys(protocolPkg.dependencies).length > 0) {
  failures.push('packages/protocol must stay zero-dependency');
} else {
  passes.push('protocol zero-dependency: PASS');
}

// AD-05: three.js object mutation may only happen in viewer, except pure data
// construction (BufferGeometry generation) in apps/web/src/data.
const webFiles = walk(join(root, 'apps/web/src'));
for (const file of webFiles) {
  const rel = relative(root, file).replaceAll('\\', '/');
  if (rel.startsWith('apps/web/src/data/')) continue;
  const source = readFileSync(file, 'utf8');
  if (/\bnew\s+THREE\./.test(source)) {
    failures.push(`${rel} uses \`new THREE.\` outside the viewer (AD-05)`);
  }
}
passes.push('three.js mutation confined to viewer/data: PASS');

// WebGPU-first rendering: WebGPURenderer chooses WebGPU and falls back to its
// WebGL2 backend internally. Application code must not reintroduce the legacy
// WebGLRenderer/GLSL pipeline, and must import the unified three/webgpu build.
const forbiddenRendering = [
  [/\bWebGLRenderer\b/, 'use WebGPURenderer (automatic WebGPU → WebGL2 fallback)'],
  [/\bWebGLRenderTarget\b/, 'use RenderTarget from three/webgpu'],
  [/\bShaderMaterial\b/, 'use TSL NodeMaterial'],
  [/\bonBeforeCompile\b/, 'use TSL NodeMaterial'],
  [/\bgl_FragColor\b/, 'use TSL NodeMaterial'],
];
let renderingFilesChecked = 0;
for (const file of [...webFiles, ...walk(join(root, 'packages/viewer/src'))]) {
  const rel = relative(root, file).replaceAll('\\', '/');
  const source = readFileSync(file, 'utf8');
  renderingFilesChecked += 1;
  for (const [pattern, hint] of forbiddenRendering) {
    if (pattern.test(source)) {
      failures.push(`${rel} still uses "${pattern.source}" (${hint})`);
    }
  }
  if (/from\s+['"]three['"]/.test(source)) {
    failures.push(`${rel} imports the classic "three" entry (use "three/webgpu")`);
  }
}
passes.push(`WebGPU-only materials/renderer imports: ${renderingFilesChecked} files checked`);

const namesSource = readFileSync(join(root, 'packages/protocol/src/tools/names.ts'), 'utf8');
const namesBlock = namesSource.match(/export const TOOL_NAMES = \[([\s\S]*?)\] as const;/);
const names = namesBlock ? [...namesBlock[1].matchAll(/'([^']+)'/g)].map((match) => match[1]) : [];
const namePattern = /^[a-zA-Z0-9_-]{1,64}$/;
if (names.length !== 12) {
  failures.push(`expected exactly 12 tool names, found ${names.length}`);
} else {
  passes.push(`tool count: 12`);
}
const invalidNames = names.filter((name) => !namePattern.test(name) || name.includes('.'));
if (invalidNames.length > 0) {
  failures.push(`invalid MCP tool names: ${invalidNames.join(', ')}`);
} else {
  passes.push('tool names match ^[a-zA-Z0-9_-]{1,64}$ (no dots)');
}

const schemaSource = readFileSync(join(root, 'packages/protocol/src/tools/schema.ts'), 'utf8');
const schemaNames = [...schemaSource.matchAll(/^\s{2}([a-z_]+):\s*\{/gm)]
  .map((match) => match[1])
  .filter((name) => names.includes(name));
if (new Set(schemaNames).size !== 12) {
  failures.push(`toolSchemas does not define all 12 tools (found ${new Set(schemaNames).size})`);
} else {
  passes.push('toolSchemas: 12 definitions');
}

for (const pass of passes) console.log(`  ✓ ${pass}`);
if (failures.length > 0) {
  console.error('Architecture check FAILED:');
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  process.exitCode = 1;
} else {
  console.log('Architecture check: PASS');
}
