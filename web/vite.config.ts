import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  // Android 11 的 WebView 仍是 Chromium 83：让 Vite/esbuild 把 inset 等 CSS
  // 和新语法降级，移动端包不再直接输出旧内核不认识的形式。
  build: { outDir: 'dist', sourcemap: false, target: 'chrome83', cssTarget: 'chrome83' },
});
