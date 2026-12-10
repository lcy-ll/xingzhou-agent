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

const run = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixture.cjs', import.meta.url));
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

for (const scenario of ['engine', 'demo', 'commands', 'commands-custom', 'commands-invalid']) {
  test(`Electron main → preload → renderer: ${scenario} [${visibleUi ? 'visible' : 'hidden'} window]`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'xingzhou-electron-'));
    try {
      const env = { ...process.env, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root, TEMP: root, TMP: root };
      for (const name of Object.keys(env)) {
        if (name.startsWith('XINGZHOU_') || name === 'ELECTRON_RUN_AS_NODE') delete env[name];
      }
      Object.assign(env, hiddenWindowEnv);
      const { stdout } = await run(electron, [fixture, scenario, root], { cwd: root, env, timeout: 45_000 });
      assert(stdout.includes(`Verified Electron ${scenario}`));
    } catch (error) {
      throw new Error(error.message);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
