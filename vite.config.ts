import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8'));

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  // the version the app says it is (in the alignment record it writes)
  define: { __APP_VERSION__: JSON.stringify(version) },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // bundled with the app: the character rig (src/app/character.ts) and the hand model (src/core/hands/mediapipe.ts)
  assetsInclude: ['**/*.fbx', '**/*.task'],
  // fs.strict off: the dev-only ?tracin=/@fs/... loader reads sample takes that live outside the project
  // watch ignores: build output and tool folders change under the dev server's feet (an app build rewrites
  // release/ while it runs, which used to end the dev server with EBUSY, and every write reloaded the page)
  server: { port: 5173, strictPort: true, fs: { strict: false }, watch: { ignored: ['**/release/**', '**/dist/**', '**/tools/**', '**/sample-data/**'] } },
  build: { outDir: 'dist', target: 'es2022' },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
} as any);
