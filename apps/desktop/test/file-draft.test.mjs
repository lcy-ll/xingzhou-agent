import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hiddenWindowEnv, visibleUi } from './visible-ui-guard.mjs';

/**
 * 文件编辑器的未保存草稿：切换视图、新聊天、切换项目、切换模式、解绑当前项目
 * 都要先问「放弃修改 / 继续编辑」。真实 Electron 链路，默认隐藏窗口。
 */
const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./file-draft-fixture.cjs', import.meta.url));
// 必须通过 require('electron') 取可执行文件路径：缺二进制时 electron 包会在此时自动补装，
// 不要绕过它直接读 node_modules/electron/path.txt。ELECTRON_OVERRIDE_DIST_PATH 语义由 electron 包保留。
const electron = (() => {
  try {
    return createRequire(import.meta.url)('electron');
  } catch (error) {
    throw new Error(
      'Electron 二进制自动补装失败，无法运行桌面端测试。请在仓库根运行 npm run install-electron --workspace @xingzhou/desktop 后重试；'
      + '仍失败时检查网络，或按 Electron 官方文档配置 npm 的 electron 镜像（electron_mirror）后重试。',
      { cause: error },
    );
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
