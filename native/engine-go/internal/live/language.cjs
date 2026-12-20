// language.cjs 为 code_intelligence 提供 TypeScript/TSX 诊断、引用与定义跳转脚本。
// 为防止打开不可信仓库时自动执行工作区 node_modules 中的任意代码，仅从受信任路径加载 typescript。
const fs = require('node:fs');
const path = require('node:path');
const argv =
  typeof __filename === 'string' && process.argv[1] && path.resolve(process.argv[1]) === __filename
    ? process.argv.slice(2)
    : process.argv.slice(1);
const [rawFile, action, line, column] = argv;
const file = path.resolve(rawFile);
const dir = path.dirname(file);

function resolveTrustedTypeScript() {
  const candidates = [];
  if (process.env.XZ_TRUSTED_TYPESCRIPT) candidates.push(process.env.XZ_TRUSTED_TYPESCRIPT);
  if (process.env.XINGZHOU_TYPESCRIPT_PATH) candidates.push(process.env.XINGZHOU_TYPESCRIPT_PATH);
  const execDir = path.dirname(process.execPath);
  candidates.push(path.resolve(execDir, '../lib/node_modules/typescript'));
  try {
    const realExecDir = path.dirname(fs.realpathSync(process.execPath));
    if (realExecDir !== execDir) candidates.push(path.resolve(realExecDir, '../lib/node_modules/typescript'));
  } catch {}
  candidates.push('/opt/homebrew/lib/node_modules/typescript');
  candidates.push('/usr/local/lib/node_modules/typescript');
  candidates.push('/usr/lib/node_modules/typescript');
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry && path.isAbsolute(entry)) candidates.push(path.join(entry, 'typescript'));
    }
  }
  if (typeof __dirname === 'string' && __dirname) {
    candidates.push(path.resolve(__dirname, '../../../desktop-wails/frontend/node_modules/typescript'));
  }
  for (const base of candidates) {
    if (!base || !path.isAbsolute(base)) continue;
    const probes = [
      base,
      path.join(base, 'lib', 'typescript.js'),
      path.join(base, 'typescript', 'lib', 'typescript.js'),
      path.join(base, 'node_modules', 'typescript', 'lib', 'typescript.js'),
    ];
    for (const p of probes) {
      try {
        if ((p.endsWith('.js') || p.endsWith('.cjs')) && fs.statSync(p).isFile()) {
          return fs.realpathSync(p);
        }
      } catch {}
    }
  }
  return '';
}

let ts;
try {
  const resolved = resolveTrustedTypeScript();
  if (!resolved) throw new Error('not found');
  ts = require(resolved);
} catch {
  console.error('未找到受信任的 typescript（为防止执行不可信仓库代码，已禁用自动加载工作区 node_modules/typescript；可全局安装 npm i -g typescript 或设置 XINGZHOU_TYPESCRIPT_PATH）');
  process.exit(1);
}
const config = ts.findConfigFile(dir, ts.sys.fileExists);
// 读取并解析指定 tsconfig.json，展开其包含的文件与编译选项。
function loadConfig(configFile) {
  const result = ts.readConfigFile(configFile, ts.sys.readFile);
  if (result.error) throw new Error(ts.flattenDiagnosticMessageText(result.error.messageText, '\n'));
  return ts.parseJsonConfigFileContent(result.config, ts.sys, path.dirname(configFile), undefined, configFile);
}

// 根配置可能只列出引用，真实文件的类型规则由包含它的子项目决定。
function fileConfig(configFile, seen = new Set()) {
  if (seen.has(configFile)) return;
  seen.add(configFile);
  const parsed = loadConfig(configFile);
  if (parsed.fileNames.includes(file)) return parsed;
  for (const ref of parsed.projectReferences || []) {
    const child = fileConfig(ts.resolveProjectReferencePath(ref), seen);
    if (child) return child;
  }
}

const project = config && (fileConfig(config) || loadConfig(config));
const options = project ? project.options : { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ESNext };
const files = project ? project.fileNames : [];
if (!files.includes(file)) files.push(file);
const service = ts.createLanguageService({
  ...ts.sys,
  getCurrentDirectory: () => dir,
  getCompilationSettings: () => options,
  getProjectReferences: () => project ? project.projectReferences : undefined,
  getScriptFileNames: () => files,
  getScriptVersion: () => '1',
  getScriptSnapshot(name) {
    const text = ts.sys.readFile(name);
    if (text !== undefined) return ts.ScriptSnapshot.fromString(text);
  },
  getDefaultLibFileName: ts.getDefaultLibFilePath,
});
const program = service.getProgram();
// 将字节偏移量转换为 1-based 的 "文件:行:列" 定位串。
function location(source, start) {
  const p = source.getLineAndCharacterOfPosition(start);
  return source.fileName + ':' + (p.line + 1) + ':' + (p.character + 1);
}
if (action === 'diagnostics') {
  for (const d of [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)]) {
    console.log(location(d.file, d.start), 'TS' + d.code, ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  }
} else {
  const offset = program.getSourceFile(file).getPositionOfLineAndCharacter(Number(line) - 1, Number(column) - 1);
  const hits =
    action === 'references'
      ? service.getReferencesAtPosition(file, offset)
      : service.getDefinitionAtPosition(file, offset);
  for (const hit of hits || []) {
    const source = program.getSourceFile(hit.fileName);
    console.log(source ? location(source, hit.textSpan.start) : hit.fileName);
  }
}
