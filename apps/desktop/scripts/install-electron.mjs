// 确保当前平台的 Electron 二进制已经安装（node_modules/electron/path.txt + dist/）。
// electron 的 npm 包没有 postinstall：二进制由 electron 包在第一次被 require 时按需下载，
// 测试夹具现已改为 require('electron')（会触发那次下载）；这里在启动和 Electron 测试前再显式跑一次，作为冗余保险。
// install.js 在已安装时直接退出，重复调用不联网。
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const electronDir = dirname(createRequire(import.meta.url).resolve('electron/package.json'));
const result = spawnSync(process.execPath, [join(electronDir, 'install.js')], { stdio: 'inherit' });
if (result.status !== 0) {
  console.error('Electron 二进制安装失败：请检查网络或 npm 的 electron 镜像配置后，重新运行 npm run install-electron --workspace @xingzhou/desktop。');
  process.exit(result.status ?? 1);
}
