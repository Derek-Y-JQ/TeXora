import { defineConfig } from 'vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = dirname(fileURLToPath(import.meta.url));

export function katexWoff2OnlyPlugin() {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]katex(\.min)?\.css(\?.*)?$/.test(id)) return null;
      return {
        code: code.replace(
          /,\s*url\(\s*['"]?[^)'"]+\.(?:woff|ttf)['"]?\s*\)\s*format\(\s*['"]?(?:woff|truetype)['"]?\s*\)/gi,
          ''
        ),
        map: null
      };
    }
  };
}

export default defineConfig({
  base: './',
  root: 'src',
  publicDir: 'public',
  plugins: [katexWoff2OnlyPlugin()],
  server: { port: 5273, strictPort: true },
  worker: { format: 'es' },
  resolve: {
    alias: [
      { find: /^monaco-editor\/esm\//, replacement: resolve(rootDir, 'node_modules/monaco-editor/esm') + '/' }
    ]
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'chrome128',
    chunkSizeWarningLimit: 8000,
    rollupOptions: {
      input: { index: resolve(rootDir, 'src/index.html') },
      output: {
        manualChunks(id) {
          if (id.includes('monaco-editor')) return 'monaco';
          return undefined;
        }
      }
    }
  }
});
