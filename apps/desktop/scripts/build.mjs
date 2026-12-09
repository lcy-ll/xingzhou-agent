import { copyFile } from 'node:fs/promises';
import { build } from 'esbuild';

await Promise.all([
  build({
    entryPoints: { main: 'src/main/index.ts', preload: 'src/preload/index.ts' },
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  build({
    entryPoints: { renderer: 'src/renderer/index.tsx' },
    outdir: 'dist',
    bundle: true,
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
]);
await copyFile('src/renderer/index.html', 'dist/index.html');
