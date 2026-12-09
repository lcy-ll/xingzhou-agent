import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  FileJournal,
  ScriptedModelAdapter,
  Workspace,
  runTaskNow,
  startTask,
} from "../dist/index.js";
import { cleanup, makeContext, makeProject, read } from "./helpers.mjs";

const CALC = `export function add(a, b) {
  return a - b;
}
`;

async function exists(projectDir, rel) {
  try {
    await fs.stat(path.join(projectDir, rel));
    return true;
  } catch {
    return false;
  }
}

async function statOf(root, rel) {
  const stat = await fs.stat(path.join(root, rel)).catch(() => null);
  return stat ? { size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile() } : null;
}

/** 记录「磁盘现状」：文件内容/类型/修改时间、备份目录全部文件、记录清单原文。 */
async function diskState(dir, artifactsDir) {
  const walk = async (root, rel = "") => {
    const result = {};
    for (const item of await fs.readdir(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) {
        Object.assign(result, await walk(root, child));
      } else {
        result[child] = {
          text: await fs.readFile(path.join(root, child), "utf8"),
          ...(await statOf(root, child)),
        };
      }
    }
    return result;
  };
  return { project: await walk(dir), backup: await walk(path.join(artifactsDir, "backup")) };
}

function edit(pathName, oldString, newString) {
  return { name: "edit_file", arguments: { path: pathName, oldString, newString } };
}

function create(pathName, content) {
  return { name: "create_file", arguments: { path: pathName, content } };
}

function projectFiles() {
  return { "calc.mjs": CALC, "notes.md": "notes v0\n" };
}

async function runEditTask(dir) {
  return runTaskNow({
    projectDir: dir,
    prompt: "修改并新增文件",
    model: new ScriptedModelAdapter([
      { text: "改两处。", toolCalls: [edit("calc.mjs", "a - b", "a + b"), edit("notes.md", "v0", "v1")] },
      { text: "再改一次并新增。", toolCalls: [edit("calc.mjs", "a + b", "a * b"), create("new.txt", "hello\n")] },
      { text: "完成。" },
    ]),
  });
}

async function entriesOf(result) {
  return JSON.parse(JSON.stringify(result.journal));
}

test("真实任务的撤销预览：反向 diff 与实际回退内容一致，预览不改动任何文件与记录", async () => {
  const dir = await makeProject(projectFiles());
  let result = null;
  try {
    result = await runEditTask(dir);
    assert.equal(result.task.status, "completed");
    assert.equal(await read(dir, "calc.mjs"), CALC.replace("a - b", "a * b"));

    const before = await diskState(dir, result.artifactsDir);
    const journalBefore = await entriesOf(result);
    const manifestBefore = await read(result.backupDir, "journal.json");

    const preview = await result.previewUndo();
    assert.equal(preview.status, "ready");
    assert.deepEqual(preview.conflicts, []);
    assert.equal(preview.checked, 4);
    assert.deepEqual(
      preview.files.map((file) => [file.path, file.change]),
      [
        ["new.txt", "delete"],
        ["calc.mjs", "restore"],
        ["notes.md", "restore"],
      ],
      "按最近一次改动的倒序排列，每个文件一条",
    );

    const calc = preview.files.find((file) => file.path === "calc.mjs");
    assert.equal(calc.conflict, null);
    assert.equal(calc.before, CALC.replace("a - b", "a * b"));
    assert.equal(calc.after, CALC);
    assert.equal(
      calc.diff,
      `--- a/calc.mjs\n+++ b/calc.mjs\n@@ -1,3 +1,3 @@\n export function add(a, b) {\n-  return a * b;\n+  return a - b;\n }\n`,
      "同一文件两次修改合并成一份净反向 diff",
    );
    const added = preview.files.find((file) => file.path === "new.txt");
    assert.equal(added.before, "hello\n");
    assert.equal(added.after, null);
    assert.equal(added.diff, "--- a/new.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-hello\n");

    // 只读：工作文件、备份、记录清单、内存里的记录与撤销报告全部不变
    assert.deepEqual(await diskState(dir, result.artifactsDir), before);
    assert.deepEqual(await entriesOf(result), journalBefore);
    assert.equal(await read(result.backupDir, "journal.json"), manifestBefore);
    assert.equal(result.lastUndo, null);

    // 预览结论与实际撤销一致
    const report = await result.undoDetailed();
    assert.deepEqual([...report.restored].sort(), ["calc.mjs", "new.txt", "notes.md"]);
    for (const file of preview.files) {
      assert.equal(await read(dir, file.path).catch(() => null), file.after, `${file.path} 回退内容`);
    }

    const after = await result.previewUndo();
    assert.equal(after.status, "already_undone");
    assert.deepEqual(after.files, []);
    assert.deepEqual(after.conflicts, []);
  } finally {
    await cleanup(dir, result?.artifactsDir);
  }
});

test("预览后人工再修改：实际撤销重新核验文件，冲突文件保持原状、正常文件照常回退", async () => {
  const dir = await makeProject(projectFiles());
  let result = null;
  try {
    result = await runEditTask(dir);
    const preview = await result.previewUndo();
    assert.equal(preview.status, "ready", JSON.stringify(preview.conflicts));
    assert.equal(preview.files.find((file) => file.path === "calc.mjs").change, "restore");

    // 预览之后用户手工改了 calc.mjs，并删除了 notes.md
    await fs.writeFile(path.join(dir, "calc.mjs"), "// 人工内容\n", "utf8");
    await fs.rm(path.join(dir, "notes.md"));

    const stale = await result.previewUndo();
    assert.equal(stale.status, "conflicts");
    assert.deepEqual(
      stale.conflicts.map((conflict) => [conflict.path, conflict.actualHash !== null]),
      [
        ["calc.mjs", true],
        ["notes.md", false],
      ],
    );
    assert.equal(stale.conflicts[0].blockedEntries, 1, "calc.mjs 更早的 1 条记录被阻断");
    assert.equal(stale.files.find((file) => file.path === "calc.mjs").change, "none");

    // 实际撤销不信任预览，重新读文件
    const report = await result.undoDetailed();
    assert.deepEqual(report.restored, ["new.txt"]);
    assert.deepEqual(
      report.conflicts.map((conflict) => conflict.path),
      ["calc.mjs", "notes.md"],
    );
    assert.equal(await read(dir, "calc.mjs"), "// 人工内容\n", "冲突文件保持人工内容");
    assert.equal(await exists(dir, "notes.md"), false, "被人工删除的文件保持删除");
    assert.equal(await exists(dir, "new.txt"), false, "无冲突的新增文件照常删除");
    assert.equal(report.conflicts[0].blockedEntries, 1);

    const again = await result.previewUndo();
    assert.equal(again.status, "already_undone");
  } finally {
    await cleanup(dir, result?.artifactsDir);
  }
});

test("同一文件多次修改：预览倒序模拟，能完整回退或停在中间的人工修改处", async () => {
  const dir = await makeProject({ "a.txt": "v0\n", "b.txt": "w0\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const { createTools } = await import("../dist/index.js");
    const editFile = createTools().find((tool) => tool.name === "edit_file");
    const run = (args) => editFile.execute(args, context);

    // a.txt：v0 → v1 → 人工 m → v2；b.txt：w0 → w1
    await run({ path: "a.txt", oldString: "v0", newString: "v1" });
    await fs.writeFile(path.join(dir, "a.txt"), "m\n", "utf8");
    await run({ path: "a.txt", oldString: "m", newString: "v2" });
    await run({ path: "b.txt", oldString: "w0", newString: "w1" });

    const preview = await context.journal.previewUndo(context.workspace);
    assert.equal(preview.status, "conflicts");
    assert.deepEqual(
      preview.files.map((file) => [file.path, file.change]),
      [
        ["b.txt", "restore"],
        ["a.txt", "restore"],
      ],
    );
    const a = preview.files.find((file) => file.path === "a.txt");
    // 最近一条记录可以回到人工内容 m，更早的记录期望 v1，对不上 → 停在 m
    assert.equal(a.before, "v2\n");
    assert.equal(a.after, "m\n");
    assert.equal(a.diff, "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-v2\n+m\n");
    assert.match(a.conflict.reason, /无法确认|手动修改|删除/);
    assert.equal(preview.conflicts.length, 1);
    assert.equal(await read(dir, "a.txt"), "v2\n", "预览不改动文件");

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["b.txt", "a.txt"]);
    assert.equal(await read(dir, "a.txt"), "m\n");
    assert.equal(await read(dir, "b.txt"), "w0\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("人工修改 / 删除 / 无法无损读取 / 备份损坏：预览给出对应冲突，文件保持原状", async () => {
  const dir = await makeProject({
    "edited.txt": "e0\n",
    "deleted.txt": "d0\n",
    "binary.txt": "b0\n",
    "corrupt.txt": "c0\n",
    "nobackup.txt": "n0\n",
  });
  const { context, artifacts } = await makeContext(dir);
  try {
    const editFile = (await import("../dist/index.js"))
      .createTools()
      .find((tool) => tool.name === "edit_file");
    for (const name of ["edited.txt", "deleted.txt", "binary.txt", "corrupt.txt", "nobackup.txt"]) {
      await editFile.execute({ path: name, oldString: "0", newString: "1" }, context);
    }
    await fs.writeFile(path.join(dir, "edited.txt"), "manual\n", "utf8");
    await fs.rm(path.join(dir, "deleted.txt"));
    await fs.rm(path.join(dir, "binary.txt"));
    await fs.writeFile(path.join(dir, "binary.txt"), Buffer.from([0x62, 0xff, 0x31, 0x0a]));
    const corrupt = context.journal.entries.find((entry) => entry.path === "corrupt.txt");
    await fs.writeFile(corrupt.backupPath, "tampered\n", "utf8");
    const nobackup = context.journal.entries.find((entry) => entry.path === "nobackup.txt");
    await fs.rm(nobackup.backupPath);

    const before = await diskState(dir, artifacts);
    const preview = await context.journal.previewUndo(context.workspace);
    assert.deepEqual(await diskState(dir, artifacts), before, "预览后工作文件、备份与清单逐字节不变");
    assert.equal(context.journal.lastUndo, null);
    assert.equal(preview.status, "conflicts");
    assert.deepEqual(preview.conflicts.map((conflict) => conflict.path), [
      "nobackup.txt",
      "corrupt.txt",
      "binary.txt",
      "deleted.txt",
      "edited.txt",
    ]);
    const reason = (name) => preview.conflicts.find((conflict) => conflict.path === name).reason;
    assert.match(reason("edited.txt"), /手动修改/);
    assert.match(reason("deleted.txt"), /删除/);
    assert.match(reason("binary.txt"), /无法读取/);
    assert.match(reason("corrupt.txt"), /指纹不符/);
    assert.match(reason("nobackup.txt"), /备份不可读/);
    for (const file of preview.files) {
      assert.equal(file.change, "none", file.path);
      assert.equal(file.diff, "", file.path);
    }
    assert.equal(preview.files.find((file) => file.path === "edited.txt").before, "manual\n");
    assert.equal(preview.files.find((file) => file.path === "binary.txt").before, null);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 5);
    assert.equal(await read(dir, "edited.txt"), "manual\n");
    assert.equal(await exists(dir, "deleted.txt"), false);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("任务删除的文件：预览为重建，撤销后内容恢复；新增文件被重建时报冲突", async () => {
  const dir = await makeProject({ "gone.txt": "keep me\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await context.journal.record({ rel: "gone.txt", before: "keep me\n", after: null });
    await fs.rm(path.join(dir, "gone.txt"));
    await context.journal.record({ rel: "added.txt", before: null, after: "fresh\n" });
    // 任务新增的文件在任务结束后被用户删掉又重建，内容已不同
    await fs.writeFile(path.join(dir, "added.txt"), "用户重建\n", "utf8");

    const preview = await context.journal.previewUndo(context.workspace);
    assert.equal(preview.status, "conflicts");
    const gone = preview.files.find((file) => file.path === "gone.txt");
    assert.equal(gone.change, "create");
    assert.equal(gone.before, null);
    assert.equal(gone.after, "keep me\n");
    assert.equal(gone.diff, "--- /dev/null\n+++ b/gone.txt\n@@ -0,0 +1,1 @@\n+keep me\n");
    assert.equal(gone.conflict, null);
    const added = preview.files.find((file) => file.path === "added.txt");
    assert.equal(added.change, "none");
    assert.match(added.conflict.reason, /手动修改/);
    assert.equal(await exists(dir, "gone.txt"), false);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["gone.txt"]);
    assert.equal(await read(dir, "gone.txt"), "keep me\n");
    assert.equal(await read(dir, "added.txt"), "用户重建\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("任务未结束 / 无可用改动 / 已撤销：预览返回明确状态", async () => {
  const dir = await makeProject(projectFiles());
  try {
    // 未结束：模型卡住不返回，任务仍在运行
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const hanging = {
      id: "hanging",
      async *stream() {
        await gate;
        yield { type: "finish", reason: "stop" };
      },
    };
    const session = startTask({ projectDir: dir, prompt: "慢一点", model: hanging });
    assert.equal(session.status, "running");
    assert.deepEqual(await session.previewUndo(), {
      status: "not_finished",
      files: [],
      conflicts: [],
      checked: 0,
    });
    release();
    await session.done;
    assert.equal(session.status, "completed");
    assert.equal((await session.previewUndo()).status, "no_changes", "任务结束后可以预览");
  } finally {
    await cleanup(dir);
  }

  const empty = await makeProject(projectFiles());
  try {
    const result = await runTaskNow({
      projectDir: empty,
      prompt: "只看不改",
      model: new ScriptedModelAdapter([{ text: "看看。", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] }, { text: "完成。" }]),
    });
    assert.equal(result.task.status, "completed");
    const preview = await result.previewUndo();
    assert.equal(preview.status, "no_changes");
    assert.deepEqual(preview.files, []);
    assert.equal(await read(empty, "calc.mjs"), CALC);
  } finally {
    await cleanup(empty);
  }
});

test("未落地的记录不算可回退改动：无改动与已撤销不会混淆", async () => {
  const dir = await makeProject({ "a.txt": "same\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const entry = await context.journal.prepare({ rel: "a.txt", before: "same\n", after: "other\n" });
    await context.journal.settle(context.workspace, entry);
    assert.equal(entry.state, "not_applied");
    const preview = await context.journal.previewUndo(context.workspace);
    assert.equal(preview.status, "no_changes");
    assert.equal(preview.checked, 1);
    assert.equal(entry.state, "not_applied");

    // 中断留下的 pending 记录：预览只在内存里判定，不改状态、不写清单
    const pending = await context.journal.prepare({ rel: "a.txt", before: "same\n", after: "other\n" });
    const manifest = await read(artifacts, "backup/journal.json");
    const pendingPreview = await context.journal.previewUndo(context.workspace);
    assert.equal(pendingPreview.status, "no_changes", "pending 且内容仍是改前：按未应用处理");
    assert.equal(pendingPreview.checked, 2);
    assert.equal(pending.state, "pending");
    assert.equal(await read(artifacts, "backup/journal.json"), manifest);

    await fs.writeFile(path.join(dir, "a.txt"), "other\n", "utf8");
    const applied = await context.journal.previewUndo(context.workspace);
    assert.equal(applied.status, "ready");
    assert.equal(applied.files[0].before, "other\n");
    assert.equal(applied.files[0].after, "same\n");
    assert.equal(pending.state, "pending", "预览不定案 pending 记录");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("中断留下的 unknown 记录：同文件更早的记录一并阻断，预览与实际撤销都不回滚", async () => {
  const dir = await makeProject({ "doc.txt": "A\n", "other.txt": "o0\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const editFile = (await import("../dist/index.js"))
      .createTools()
      .find((tool) => tool.name === "edit_file");

    // 第一条记录 A → B：已应用
    await editFile.execute({ path: "doc.txt", oldString: "A", newString: "B" }, context);
    // 第二条记录 B → C：写入前把文件改成 X（既不是 B 也不是 C），settle 只能定案为 unknown
    const interrupted = await context.journal.prepare({ rel: "doc.txt", before: "B\n", after: "C\n" });
    await fs.writeFile(path.join(dir, "doc.txt"), "X\n", "utf8");
    await context.journal.settle(context.workspace, interrupted);
    assert.equal(interrupted.state, "unknown");
    // 用户随后把文件恢复成 B
    await fs.writeFile(path.join(dir, "doc.txt"), "B\n", "utf8");
    // 同一任务里另一个无关文件
    await editFile.execute({ path: "other.txt", oldString: "o0", newString: "o1" }, context);

    const before = await diskState(dir, artifacts);
    const preview = await context.journal.previewUndo(context.workspace);
    assert.equal(preview.checked, 3);
    assert.equal(preview.status, "conflicts");
    assert.deepEqual(preview.conflicts.map((conflict) => conflict.path), ["doc.txt"]);
    assert.equal(preview.conflicts[0].blockedEntries, 1, "unknown 记录同样阻断同文件更早的记录");
    const doc = preview.files.find((file) => file.path === "doc.txt");
    assert.equal(doc.change, "none", "不预报把 B 回滚成 A");
    assert.equal(doc.before, "B\n");
    assert.equal(doc.after, "B\n");
    assert.equal(doc.diff, "");
    assert.match(doc.conflict.reason, /无法确认/);
    assert.deepEqual(await diskState(dir, artifacts), before, "预览不改动文件与记录");
    assert.equal(context.journal.lastUndo, null);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["other.txt"]);
    assert.deepEqual(report.conflicts.map((conflict) => conflict.path), ["doc.txt"]);
    assert.equal(report.conflicts[0].blockedEntries, 1);
    assert.equal(await read(dir, "doc.txt"), "B\n", "unknown 记录保留用户内容，旧记录不跨过冲突回滚");
    assert.equal(await read(dir, "other.txt"), "o0\n", "同任务无关文件照常撤销");
    const [first, second] = context.journal.entries.filter((entry) => entry.path === "doc.txt");
    assert.equal(first.state, "blocked");
    assert.equal(second.state, "conflict");
  } finally {
    await cleanup(dir, artifacts);
  }
});
