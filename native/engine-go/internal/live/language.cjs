// 使用目标工程的 TypeScript 版本和 tsconfig，按需创建语言服务。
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
let options = { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ESNext };
let files = [];
if (config) {
  const result = ts.readConfigFile(config, ts.sys.readFile);
  if (result.error) throw new Error(ts.flattenDiagnosticMessageText(result.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(result.config, ts.sys, path.dirname(config));
  options = parsed.options;
  files = parsed.fileNames;
}
if (!files.includes(file)) files.push(file);
const service = ts.createLanguageService({
  ...ts.sys,
  getCurrentDirectory: () => dir,
  getCompilationSettings: () => options,
  getScriptFileNames: () => files,
  getScriptVersion: () => '1',
  getScriptSnapshot(name) {
    const text = ts.sys.readFile(name);
    if (text !== undefined) return ts.ScriptSnapshot.fromString(text);
  },
  getDefaultLibFileName: ts.getDefaultLibFilePath,
});
const program = service.getProgram();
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
  for (const hit of hits || []) console.log(location(program.getSourceFile(hit.fileName), hit.textSpan.start));
}
