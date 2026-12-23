import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      // One three.js runtime for both our code and addons (OrbitControls,
      // GLTFLoader, ...). WebGPURenderer selects WebGPU first and falls back
      // to its WebGL2 backend when WebGPU is unavailable.
      { find: /^three$/, replacement: 'three/webgpu' },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome110',
    sourcemap: false,
  },
});
