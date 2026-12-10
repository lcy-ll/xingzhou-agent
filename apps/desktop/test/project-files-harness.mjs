import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 纯 Node 测试共用的打包入口：把主进程的 engine-tasks 与 project-files 分别打包后直接调用，
// 不启动 Electron、不创建窗口。plugins 仅供单个测试注入文件系统钩子。
export async function buildDesktopMain(plugins = []) {
  const outDir = await mkdtemp(join(tmpdir(), 'xingzhou-desktop-main-'));
  const options = { bundle: true, platform: 'node', format: 'esm', plugins };
  try {
    const outputs = {};
    for (const name of ['engine-tasks', 'project-files']) {
      const outfile = join(outDir, `${name}.mjs`);
      await build({ ...options, entryPoints: [fileURLToPath(new URL(`../src/main/${name}.ts`, import.meta.url))], outfile });
      outputs[name] = outfile;
    }
    return {
      ...(await import(outputs['engine-tasks'])),
      ...(await import(outputs['project-files'])),
    };
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

/**
 * 按 index.ts 的接线方式组装真实的绑定记录与文件入口：
 * 绑定走 addProject（记录规范化路径与 dev:ino），文件操作经 projectWorkspace 复核身份。
 */
export async function desktopFilesFor(dir, { createEngineTasks, createProjectFiles }) {
  const real = createEngineTasks({});
  // 绑定记录以规范化路径（realpath）为键，文件操作要用返回的这个路径。
  const project = await real.addProject(dir);
  const files = createProjectFiles(bound => real.hasProject(bound), bound => real.projectWorkspace(bound));
  return { real, files, dir: project.dir };
}
