// language.cjs 为 code_intelligence 提供 TypeScript/TSX 诊断、引用与定义跳转脚本，复用目标工程自身的 TypeScript 与 tsconfig。
const path = require('node:path');
const [file, action, line, column] = process.argv.slice(1);
const dir = path.dirname(file);
let ts;
try {
  ts = require(require.resolve('typescript', { paths: [dir] }));
} catch {
  console.error('请在项目中安装 typescript');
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
