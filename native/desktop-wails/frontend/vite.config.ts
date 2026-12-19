/** Vite 前端构建配置：启用 React 插件并将产物输出至 dist 供 Wails 内嵌。 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const frontendRoot = fileURLToPath(new URL('.', import.meta.url));

/**
 * 把仓库根目录的独立麻将小游戏（mahjong/）挂到 /mahjong/ 静态路径：
 * 开发服务器直接透传文件；构建结束时复制 index.html、css/、js/ 到 dist/mahjong/，
 * 供 Wails 嵌入后在未绑定项目的群聊「麻将」面板里用 iframe 加载。
 */
function mahjongStaticPlugin(): Plugin {
  const gameRoot = path.resolve(frontendRoot, '../../../mahjong');
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
  };
  const safeJoin = (rel: string): string | null => {
    const full = path.resolve(gameRoot, rel.replace(/^\/+/, ''));
    return full === gameRoot || full.startsWith(gameRoot + path.sep) ? full : null;
  };
  const copyGame = (outDir: string) => {
    const target = path.join(outDir, 'mahjong');
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(gameRoot, 'index.html'), path.join(target, 'index.html'));
    for (const sub of ['css', 'js']) {
      fs.cpSync(path.join(gameRoot, sub), path.join(target, sub), { recursive: true });
    }
  };
  return {
    name: 'xingzhou-mahjong-static',
    configureServer(server) {
      server.middlewares.use('/mahjong', (req, res, next) => {
        const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
        const file = safeJoin(urlPath === '/' || urlPath === '' ? 'index.html' : urlPath);
        if (!file) {
          next();
          return;
        }
        fs.stat(file, (statErr, stat) => {
          if (statErr || !stat.isFile()) {
            next();
            return;
          }
          res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
          fs.createReadStream(file).pipe(res);
        });
      });
    },
    closeBundle() {
      copyGame(path.join(frontendRoot, 'dist'));
    },
  };
}

export default defineConfig({
  plugins: [react(), mahjongStaticPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
