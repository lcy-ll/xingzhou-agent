// 把 apps/desktop/dist 打成当前主机架构的 macOS .app（adhoc 签名、仅本机使用）。
// 只暂存运行所需文件：package.json + dist/。引擎、协议和 React 都已由 esbuild 打进
// dist 的产物，因此不需要 node_modules；开发依赖和测试夹具不会进入 .app。
// 产物显示名（bundle 名、输出目录名）只在这里的 bundleName 改；应用包内 package.json
// 的 name 仍取自 apps/desktop/package.json，userData 目录因此与 npm start 一致。
import { createRequire, isBuiltin } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { packager } from '@electron/packager';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, '..');
const out = join(desktop, 'release');
const appRoot = resolve(desktop, '..', '..');
const files = ['main.cjs', 'preload.cjs', 'index.html', 'renderer.js', 'renderer.css'];
// 传给 @electron/packager 的 name：决定 .app 名、可执行文件名和 Info.plist 的 CFBundleName。
const bundleName = '行舟';

async function checkBuild() {
  const pkg = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
  const version = pkg.devDependencies?.electron;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`apps/desktop/package.json 必须固定 Electron 的精确版本，当前是 ${JSON.stringify(version)}。`);
  }
  const electron = createRequire(import.meta.url)('electron/package.json').version;
  if (electron !== version) throw new Error(`已安装的 Electron ${electron} 与固定的 ${version} 不一致，请先 npm ci。`);
  for (const file of ['main.cjs', 'preload.cjs']) {
    const source = await readFile(join(desktop, 'dist', file), 'utf8');
    const external = [...source.matchAll(/require\((["'])([^"']+)\1\)/g)].map(match => match[2]);
    const bad = external.filter(id => id !== 'electron' && !isBuiltin(id));
    if (bad.length) throw new Error(`dist/${file} 依赖了未打包进来的模块：${bad.join('、')}。`);
  }
  for (const file of files) await stat(join(desktop, 'dist', file));
  return version;
}

async function checkProduct(bundle, arch) {
  const problems = [];
  const need = [
    `Contents/MacOS/${bundleName}`, 'Contents/Frameworks/Electron Framework.framework', 'Contents/Info.plist',
    ...files.map(file => `Contents/Resources/app/dist/${file}`),
  ];
  for (const file of need) {
    try { await stat(join(bundle, file)); } catch { problems.push(`缺少 ${file}`); }
  }
  for (const extra of ['Contents/Resources/app/node_modules', 'Contents/Resources/app/test', 'Contents/Resources/app/src']) {
    try { await stat(join(bundle, extra)); problems.push(`不应打包 ${extra}`); } catch { /* 不存在才正确 */ }
  }
  // 应用名决定 userData 目录：必须是 @xingzhou/desktop，且不能有 productName 把它改掉。
  const { name, productName } = JSON.parse(await readFile(join(bundle, 'Contents/Resources/app/package.json'), 'utf8'));
  const expectedName = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8')).name;
  if (name !== expectedName || productName !== undefined) problems.push(`应用包 package.json 的应用名应为 ${expectedName} 且不含 productName，实际是 ${JSON.stringify({ name, productName })}`);
  const plist = await readFile(join(bundle, 'Contents/Info.plist'), 'utf8');
  const display = `<key>CFBundleDisplayName</key>\n    <string>${bundleName}</string>`;
  if (!plist.includes(`<key>CFBundleExecutable</key>\n    <string>${bundleName}</string>`)) problems.push(`Info.plist 的可执行文件名不是 ${bundleName}`);
  if (!plist.includes(`<key>CFBundleName</key>\n    <string>${bundleName}</string>`)) problems.push(`Info.plist 的 CFBundleName 不是 ${bundleName}`);
  if (!plist.includes(display)) problems.push(`Info.plist 的 CFBundleDisplayName 不是 ${bundleName}`);
  const archOf = { arm64: 0x0100000c, x64: 0x01000007 };
  for (const file of [`Contents/MacOS/${bundleName}`, 'Contents/Frameworks/Electron Framework.framework/Electron Framework']) {
    try {
      const head = await readFile(join(bundle, file));
      const cputype = head.readUInt32LE(4);
      if (head.readUInt32LE(0) !== 0xfeedfacf || cputype !== archOf[arch]) problems.push(`${file} 不是 ${arch} 可执行文件`);
    } catch { problems.push(`无法读取 ${file}`); }
  }
  if (problems.length) throw new Error(`产物结构不符合预期：\n- ${problems.join('\n- ')}`);
}

async function main() {
  if (process.platform !== 'darwin') throw new Error(`只支持 macOS 打包，当前是 ${process.platform}。`);
  if (process.env.XINGZHOU_VISIBLE_UI === '1') throw new Error('打包不需要打开界面，请先 unset XINGZHOU_VISIBLE_UI。');
  const arch = process.arch;
  const electronVersion = await checkBuild();
  const stage = await mkdtemp(join(tmpdir(), 'xingzhou-package-'));
  const bundle = join(out, `${bundleName}-darwin-${arch}`, `${bundleName}.app`);
  try {
    await mkdir(join(stage, 'dist'), { recursive: true });
    const { name, version, main: entry } = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
    // 只保留与 npm start 相同的应用名，打包后的 userData 目录因此与开发启动一致。
    // 显示名「行舟」只通过上面 packager 的 name 选项设置，这里绝不能写 productName。
    await writeFile(join(stage, 'package.json'), `${JSON.stringify({ name, version, main: entry }, null, 2)}\n`);
    for (const file of files) await writeFile(join(stage, 'dist', file), await readFile(join(desktop, 'dist', file)));
    await rm(dirname(bundle), { recursive: true, force: true });
    await packager({
      dir: stage, out, name: bundleName, platform: 'darwin', arch, electronVersion,
      // packager 默认用 name 拼 bundle id，非 ASCII 的「行舟」会被剔成空的 com.electron.，这里显式给一个。
      appBundleId: 'com.xingzhou.desktop',
      asar: false, prune: false, overwrite: true,
      extendInfo: { CFBundleDisplayName: bundleName },
    });
    await checkProduct(bundle, arch);
    // Electron 预编译包的签名在改名、替换 Info.plist 后失效；本机自用只需 adhoc 重签。
    const signed = spawnSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { encoding: 'utf8' });
    if (signed.status !== 0 || signed.error) {
      throw new Error(`codesign 重签失败：${signed.error?.message ?? signed.stderr}`);
    }
    const verified = spawnSync('codesign', ['--verify', '--deep', '--strict', bundle], { encoding: 'utf8' });
    if (verified.status !== 0 || verified.error) {
      throw new Error(`重签后的签名校验失败：${verified.error?.message ?? verified.stderr}`);
    }
  } catch (error) {
    await rm(dirname(bundle), { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
    throw new Error(`打包失败，已清理输出目录，没有可用的 .app。原因：${error.message}`, { cause: error });
  }
  await rm(stage, { recursive: true, force: true });
  console.log(`已生成 ${bundle}（Electron ${electronVersion}，darwin-${arch}，adhoc 签名）`);
}

await main();
