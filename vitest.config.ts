import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * Vitest runs against built workspace packages. A tiny resolver maps the
 * NodeNext-style `./foo.js` specifiers used in TS sources back to `./foo.ts`,
 * so tests can also import sources directly without a build step.
 */
const tsJsExtensionPlugin = {
  name: 'scenepilot-ts-js-extension',
  enforce: 'pre' as const,
  resolveId(source: string, importer: string | undefined) {
    if (!importer || !source.startsWith('.') || !source.endsWith('.js')) return null;
    const candidate = resolve(dirname(importer), source.replace(/\.js$/, '.ts'));
    return existsSync(candidate) ? candidate : null;
  },
};

export default defineConfig({
  plugins: [tsJsExtensionPlugin],
  resolve: {
    alias: [{ find: /^three$/, replacement: 'three/webgpu' }],
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts'],
    environment: 'node',
    pool: 'threads',
    testTimeout: 20_000,
    hookTimeout: 20_000,
    reporters: ['default'],
  },
});
