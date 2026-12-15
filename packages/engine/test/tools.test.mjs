import test from "node:test";
import assert from "node:assert/strict";
import { chmod, symlink } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { cleanup, expectToolError, makeContext, makeProject, read } from "./helpers.mjs";

test("edit_file 唯一匹配成功，并保存原内容与前后状态", async () => {
  const dir = await makeProject({ "src/a.txt": "alpha\nbeta\ngamma\n" });
  const { context, changes, artifacts, tool } = await makeContext(dir);
  try {
    const result = await tool("edit_file").execute(
      { path: "src/a.txt", oldString: "beta", newString: "BETA" },
      context,
    );
    assert.equal(result.replacements, 1);
    assert.equal(await read(dir, "src/a.txt"), "alpha\nBETA\ngamma\n");
    assert.equal(context.journal.entries.length, 1);
    const entry = context.journal.entries[0];
    assert.equal(entry.change, "modified");
    assert.equal(entry.beforeBytes, 17);
    assert.match(entry.beforeHash, /^[0-9a-f]{64}$/);
    assert.notEqual(entry.beforeHash, entry.afterHash);
    assert.equal(await read(artifacts, "backup/001-src__a.txt"), "alpha\nbeta\ngamma\n");
    assert.deepEqual(changes, [{ path: "src/a.txt", change: "modified" }]);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("edit_file 匹配不唯一时拒绝写入", async () => {
  const dir = await makeProject({ "a.txt": "foo foo foo\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const error = await expectToolError(
      tool("edit_file").execute({ path: "a.txt", oldString: "foo", newString: "bar" }, context),
      "edit_not_unique",
    );
    assert.match(error.message, /匹配到 3 处/);
    assert.equal(await read(dir, "a.txt"), "foo foo foo\n");
    assert.equal(context.journal.entries.length, 0);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("edit_file 唯一匹配失败时报告 edit_no_match", async () => {
  const dir = await makeProject({ "a.txt": "hello\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    await expectToolError(
      tool("edit_file").execute({ path: "a.txt", oldString: "absent", newString: "x" }, context),
      "edit_no_match",
    );
    assert.equal(await read(dir, "a.txt"), "hello\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("create_file 默认拒绝覆盖已有文件", async () => {
  const dir = await makeProject({ "a.txt": "keep\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    await expectToolError(
      tool("create_file").execute({ path: "a.txt", content: "clobber\n" }, context),
      "invalid_argument",
    );
    assert.equal(await read(dir, "a.txt"), "keep\n");
    const created = await tool("create_file").execute({ path: "nested/new.txt", content: "hi\n" }, context);
    assert.equal(created.change, "added");
    assert.equal(await read(dir, "nested/new.txt"), "hi\n");
    const entry = context.journal.entries.at(-1);
    assert.equal(entry.change, "added");
    assert.equal(entry.beforeHash, null);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("路径越界与受保护目录被拒绝", async () => {
  const dir = await makeProject({ "a.txt": "x\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    await expectToolError(
      tool("edit_file").execute({ path: "../outside.txt", oldString: "x", newString: "y" }, context),
      "path_escape",
    );
    await expectToolError(tool("read_lines").execute({ path: "/etc/passwd" }, context), "path_escape");
    await expectToolError(
      tool("create_file").execute({ path: ".git/config", content: "" }, context),
      "write_denied",
    );
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("未授权时 run_command 一律拒绝", async () => {
  const dir = await makeProject({ "a.txt": "x\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const error = await expectToolError(
      tool("run_command").execute({ command: "node", args: ["-v"] }, context),
      "command_not_authorized",
    );
    assert.match(error.message, /未授权/);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("授权列表与禁止规则都会拦截命令", async () => {
  const dir = await makeProject({ "a.txt": "x\n" });
  const { context, artifacts, tool } = await makeContext(dir, {
    authorization: { allowedCommands: ["node"] },
  });
  try {
    await expectToolError(
      tool("run_command").execute({ command: "git", args: ["status"] }, context),
      "command_denied",
    );
    const error = await expectToolError(
      tool("run_command").execute({ command: "node", args: ["-e", "1"] }, context),
      "command_denied",
    );
    assert.match(error.message, /禁止规则/);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("run_command 校验实际工作目录和工具路径参数", async () => {
  const dir = await makeProject({ "nested/script.mjs": "console.log(process.cwd());" });
  const { context, artifacts, tool } = await makeContext(dir, {
    authorization: { allowedCommands: ["node"] },
  });
  try {
    await symlink(artifacts, join(dir, "outside"), process.platform === "win32" ? "junction" : "dir");
    const run = input => tool("run_command").execute({ command: "node", ...input }, context);
    await expectToolError(run({ cwd: "outside", args: ["--version"] }), "path_escape");
    await expectToolError(run({ cwd: artifacts, args: ["--version"] }), "path_escape");
    await expectToolError(run({ command: process.execPath, args: ["--version"] }), "command_denied");
    const outsideArgs = [
      resolve(artifacts, "script.mjs"),
      "--import=/outside.mjs",
      "--import=../../outside.mjs",
      "--import=file:///outside.mjs",
      "@/outside.txt",
      "--import=C:\\outside.mjs",
    ];
    for (const arg of outsideArgs) {
      const error = await expectToolError(run({ args: [arg] }), "command_denied");
      assert.match(error.message, /绝对路径|越出项目目录/);
    }

    await symlink(join(dir, "nested"), join(dir, "inside"), process.platform === "win32" ? "junction" : "dir");
    const result = await run({ cwd: "inside", args: ["script.mjs"] });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), join(context.workspace.root, "nested"));
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("run_command 不从项目目录解析 PATH 中的相对条目", { skip: process.platform === "win32" }, async () => {
  const name = "xz-fixture-path-command";
  const dir = await makeProject({ [`bin/${name}`]: "#!/bin/sh\nexit 0\n" });
  const { context, artifacts, tool } = await makeContext(dir, {
    authorization: { allowedCommands: [name] },
  });
  const originalPath = process.env.PATH;
  try {
    await chmod(join(dir, "bin", name), 0o755);
    process.env.PATH = ["bin", "/usr/bin", "/bin"].join(delimiter);
    await assert.rejects(
      tool("run_command").execute({ command: name }, context),
      /ENOENT/,
    );
    process.env.PATH = join(context.workspace.root, "bin");
    assert.equal((await tool("run_command").execute({ command: name }, context)).exitCode, 0);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await cleanup(dir, artifacts);
  }
});

test("run_command 成功时返回摘要与退出码", async () => {
  const dir = await makeProject({ "hello.mjs": "console.log('hi from demo');\n" });
  const { context, artifacts, tool } = await makeContext(dir, {
    authorization: { allowedCommands: ["node"] },
  });
  try {
    const result = await tool("run_command").execute(
      { command: "node", args: ["hello.mjs"], purpose: "冒烟" },
      context,
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.cwd, ".");
    assert.match(result.stdout, /hi from demo/);
    assert.match(result.summary, /退出码 0/);
    assert.equal(result.timedOut, false);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("run_command 超时会终止子进程并标记 timedOut", async () => {
  const dir = await makeProject({ "sleep.mjs": "setTimeout(() => {}, 5000);\n" });
  const { context, artifacts, tool } = await makeContext(dir, {
    authorization: { allowedCommands: ["node"] },
  });
  try {
    const result = await tool("run_command").execute(
      { command: "node", args: ["sleep.mjs"], timeoutMs: 200 },
      context,
    );
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assert.ok(result.durationMs < 4000, `耗时 ${result.durationMs}ms 应远小于脚本运行时间`);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("run_command 可被取消", async () => {
  const dir = await makeProject({ "sleep.mjs": "setTimeout(() => {}, 5000);\n" });
  const { context, artifacts, controller, tool } = await makeContext(dir, {
    authorization: { allowedCommands: ["node"] },
  });
  try {
    setTimeout(() => controller.abort(), 100);
    const result = await tool("run_command").execute(
      { command: "node", args: ["sleep.mjs"] },
      context,
    );
    assert.equal(result.cancelled, true);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("list_dir 跳过 node_modules 与 .git", async () => {
  const dir = await makeProject({
    "src/a.js": "1\n",
    "node_modules/pkg/index.js": "1\n",
    ".git/config": "1\n",
  });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const output = await tool("list_dir").execute({ path: ".", depth: 3 }, context);
    const paths = output.entries.map((entry) => entry.path);
    assert.ok(paths.includes("src/a.js"));
    assert.ok(!paths.some((item) => item.startsWith("node_modules")));
    assert.ok(!paths.some((item) => item.startsWith(".git")));
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("FileJournal 记录同一文件的净改动", async () => {
  const dir = await makeProject({ "a.txt": "one\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await context.journal.record({ rel: "a.txt", before: "one\n", after: "two\n" });
    await context.journal.record({ rel: "a.txt", before: "two\n", after: "three\n" });
    assert.deepEqual(context.journal.diffInputs(), [
      { path: "a.txt", before: "one\n", after: "three\n" },
    ]);
    assert.equal(context.journal.entries.length, 2);
    assert.equal(context.journal.entries[0].change, "modified");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("read_lines 在工具内按字符上限分页，不截断 nextStartLine", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line-${i + 1}-${"x".repeat(120)}`);
  const dir = await makeProject({ "long.txt": `${lines.join("\n")}\n` });
  const { context, artifacts, tool } = await makeContext(dir, {
    limits: { maxToolResultChars: 1_200, maxReadLines: 400 },
  });
  try {
    const first = await tool("read_lines").execute({ path: "long.txt", startLine: 1 }, context);
    assert.equal(first.truncated, true);
    assert.ok(first.endLine >= 1 && first.endLine < 40);
    assert.equal(first.nextStartLine, first.endLine + 1);
    assert.ok(JSON.stringify({ ok: true, result: first }).length <= 1_200);

    const second = await tool("read_lines").execute(
      { path: "long.txt", startLine: first.nextStartLine },
      context,
    );
    assert.equal(second.startLine, first.nextStartLine);
    assert.match(second.content, new RegExp(`line-${first.nextStartLine}-`));
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("delete_file 删除前备份并支持撤销重建，拒绝目录、软链与受保护路径", async () => {
  const dir = await makeProject({
    "src/obsolete.ts": "export const old = 1;\n",
    "src/keep.ts": "export const keep = 2;\n",
    ".git/HEAD": "ref: refs/heads/main\n",
  });
  const { context, changes, artifacts, tool } = await makeContext(dir);
  try {
    await symlink(join(dir, "src/keep.ts"), join(dir, "src/link.ts"));
    await expectToolError(tool("delete_file").execute({ path: "src" }, context), "not_a_file");
    await expectToolError(tool("delete_file").execute({ path: "src/link.ts" }, context), "path_escape");
    await expectToolError(tool("delete_file").execute({ path: ".git/HEAD" }, context), "write_denied");

    const deleted = await tool("delete_file").execute({ path: "src/obsolete.ts" }, context);
    assert.equal(deleted.change, "deleted");
    assert.equal(deleted.state, "applied");
    assert.equal(await context.workspace.exists("src/obsolete.ts"), false);
    assert.deepEqual(changes, [{ path: "src/obsolete.ts", change: "deleted" }]);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["src/obsolete.ts"]);
    assert.equal(await read(dir, "src/obsolete.ts"), "export const old = 1;\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("find_files 与 search 自动跳过构建产物目录和根 .gitignore 忽略项", async () => {
  const dir = await makeProject({
    ".gitignore": "*.log\ntmp-out/\n",
    "src/app.ts": "export const marker = 'find-me';\n",
    "src/nested/app.test.mjs": "export const marker = 'find-me';\n",
    "dist/app.js": "export const marker = 'find-me';\n",
    "build/output.ts": "export const marker = 'find-me';\n",
    "tmp-out/gen.ts": "export const marker = 'find-me';\n",
    "debug.log": "marker = 'find-me'\n",
  });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const allTs = await tool("find_files").execute({ pattern: "*.ts" }, context);
    assert.deepEqual(allTs.files, ["src/app.ts"]);

    const tests = await tool("find_files").execute({ pattern: "src/**/*.test.mjs" }, context);
    assert.deepEqual(tests.files, ["src/nested/app.test.mjs"]);

    const found = await tool("search").execute({ pattern: "find-me" }, context);
    assert.deepEqual(found.matches.map((m) => m.path).sort(), ["src/app.ts", "src/nested/app.test.mjs"]);
  } finally {
    await cleanup(dir, artifacts);
  }
});
