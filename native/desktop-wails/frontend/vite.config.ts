/** Vite 前端构建配置：启用 React 插件并将产物输出至 dist 供 Wails 内嵌。 */

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
