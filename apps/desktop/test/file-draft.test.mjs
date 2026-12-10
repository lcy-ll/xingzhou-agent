import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hiddenWindowEnv, visibleUi } from './visible-ui-guard.mjs';

/**
 * 文件编辑器的未保存草稿：切换视图、新任务、切换项目、切换模式、解绑当前项目
 * 都要先问「放弃修改 / 继续编辑」。真实 Electron 链路，默认隐藏窗口。
 */
const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./file-draft-fixture.cjs', import.meta.url));
const electronDir = dirname(createRequire(import.meta.url).resolve('electron/package.json'));
const electron = await (async () => {
  try {
    const name = await readFile(join(electronDir, 'path.txt'), 'utf8');
    const path = join(process.env.ELECTRON_OVERRIDE_DIST_PATH || join(electronDir, 'dist'), name.trim());
    await access(path);
    return path;
  } catch (error) {
    throw new Error('请先安装 Electron 二进制，再运行桌面端测试。', { cause: error });
  }
})();

test(`file editor asks before dropping an unsaved draft [${visibleUi ? 'visible' : 'hidden'} window]`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'xingzhou-file-draft-'));
  try {
    const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
    for (const name of Object.keys(env)) {
      if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
    }
    Object.assign(env, hiddenWindowEnv);
    const { stdout } = await run(electron, [fixture, root], { cwd: root, env, timeout: 60_000 });
    assert(stdout.includes('Verified file-draft guard'));
  } catch (error) {
    throw new Error(error.message);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
