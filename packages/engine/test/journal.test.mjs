import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CommandPolicy,
  DEFAULT_LIMITS,
  FileJournal,
  Workspace,
  createTools,
} from "../dist/index.js";
import { cleanup, expectToolError, makeContext, makeProject, read } from "./helpers.mjs";

async function exists(projectDir, rel) {
  try {
    await fs.stat(path.join(projectDir, rel));
    return true;
  } catch {
    return false;
  }
}

function toolOf(name) {
  const found = createTools().find((item) => item.name === name);
  if (!found) throw new Error(`未知工具 ${name}`);
  return found;
}

test("改前状态先持久化：备份与记录清单写在修改项目文件之前", async () => {
  const dir = await makeProject({ "src/a.txt": "alpha\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const entry = await context.journal.prepare({
      rel: "src/a.txt",
      before: "alpha\n",
      after: "ALPHA\n",
    });
    // 只做了记录，项目文件还没动
    assert.equal(entry.state, "pending");
    assert.equal(await read(dir, "src/a.txt"), "alpha\n");
    assert.equal(await read(artifacts, "backup/001-src__a.txt"), "alpha\n");

    const manifest = JSON.parse(await read(artifacts, "backup/journal.json"));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.entries.length, 1);
    assert.equal(manifest.entries[0].path, "src/a.txt");
    assert.equal(manifest.entries[0].state, "pending");
    assert.equal(manifest.entries[0].beforeExists, true);
    assert.equal(manifest.entries[0].beforeHash, entry.beforeHash);

    await context.journal.settle(context.workspace, entry);
    assert.equal(entry.state, "not_applied", "还没写文件，核验结果应是未应用");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("备份目录不可用时拒绝写入，原件保持不变", async () => {
  const dir = await makeProject({ "a.txt": "keep\n" });
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-artifacts-"));
  try {
    const blockedBackupDir = path.join(artifacts, "backup");
    await fs.writeFile(blockedBackupDir, "我占用了备份目录的路径", "utf8");
    const workspace = await Workspace.open(dir);
    const journal = new FileJournal(blockedBackupDir);
    const context = {
      workspace,
      journal,
      policy: new CommandPolicy(),
      limits: { ...DEFAULT_LIMITS },
      signal: new AbortController().signal,
      onFileChanged: () => {},
    };

    const error = await expectToolError(
      toolOf("edit_file").execute({ path: "a.txt", oldString: "keep", newString: "clobber" }, context),
      "journal_failed",
    );
    assert.match(error.message, /已放弃写入/);
    assert.equal(await read(dir, "a.txt"), "keep\n");
    assert.equal(journal.entries.length, 0);

    const report = await journal.undoDetailed(workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(await read(dir, "a.txt"), "keep\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("深路径改前备份不会因文件名过长失败，且仍可撤销", async () => {
  // 序号 + 可读名超过 255 字节：旧实现会 ENAMETOOLONG
  const deep = `${Array.from({ length: 14 }, (_, i) => `segment-${String(i).padStart(2, "0")}-abcdefgh`).join("/")}/deep.txt`;
  const dir = await makeProject({ [deep]: "alpha\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const result = await toolOf("edit_file").execute({ path: deep, oldString: "alpha", newString: "ALPHA" }, context);
    assert.equal(result.state, "applied");
    assert.equal(await read(dir, deep), "ALPHA\n");

    const entry = context.journal.entries.at(-1);
    const backupName = path.basename(entry.backupPath);
    assert.ok(Buffer.byteLength(backupName, "utf8") <= 255, `备份文件名应在 255 字节内：${backupName.length}`);
    assert.match(backupName, /^\d{3}-[0-9a-f]{16}-deep\.txt$/);
    assert.equal(await read(path.dirname(entry.backupPath), backupName), "alpha\n");

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, [deep]);
    assert.deepEqual(report.conflicts, []);
    assert.equal(await read(dir, deep), "alpha\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("普通路径仍用可读备份名", async () => {
  const dir = await makeProject({ "src/a.txt": "alpha\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await context.journal.prepare({ rel: "src/a.txt", before: "alpha\n", after: "ALPHA\n" });
    assert.equal(await read(artifacts, "backup/001-src__a.txt"), "alpha\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("新增文件记录原本不存在，撤销时删除该文件", async () => {
  const dir = await makeProject({});
  const { context, artifacts } = await makeContext(dir);
  try {
    const result = await toolOf("create_file").execute({ path: "nested/new.txt", content: "hi\n" }, context);
    assert.equal(result.change, "added");
    assert.equal(result.state, "applied");
    assert.equal(result.beforeExists, false);
    assert.equal(result.beforeHash, null);
    const entry = context.journal.entries.at(-1);
    assert.equal(entry.beforeExists, false);
    assert.equal(entry.beforeHash, null);
    assert.equal(entry.backupPath, null);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["nested/new.txt"]);
    assert.deepEqual(report.conflicts, []);
    assert.equal(await exists(dir, "nested/new.txt"), false);

    // 重复撤销不会二次动作，也不会报新冲突
    const again = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(again.restored, []);
    assert.deepEqual(again.conflicts, []);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("写入失败时记录定案为未应用，撤销不碰文件", async () => {
  const dir = await makeProject({ "a.txt": "keep\n" });
  const { context, artifacts } = await makeContext(dir);
  const originalWrite = context.workspace.writeText.bind(context.workspace);
  try {
    context.workspace.writeText = async () => {
      throw new Error("模拟磁盘写入失败");
    };
    const error = await expectToolError(
      toolOf("edit_file").execute({ path: "a.txt", oldString: "keep", newString: "clobber" }, context),
      "write_failed",
    );
    assert.match(error.message, /未应用/);
    assert.equal(await read(dir, "a.txt"), "keep\n");

    const entry = context.journal.entries.at(-1);
    assert.equal(entry.state, "not_applied");
    assert.match(entry.error, /模拟磁盘写入失败/);

    context.workspace.writeText = originalWrite;
    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.deepEqual(report.conflicts, []);
    assert.equal(await read(dir, "a.txt"), "keep\n");
  } finally {
    context.workspace.writeText = originalWrite;
    await cleanup(dir, artifacts);
  }
});

test("写入抛错但内容已落地时记录定案为已应用，撤销可回滚", async () => {
  const dir = await makeProject({ "a.txt": "keep\n" });
  const { context, artifacts } = await makeContext(dir);
  const originalWrite = context.workspace.writeText.bind(context.workspace);
  try {
    context.workspace.writeText = async (rel, text, maxBytes) => {
      await originalWrite(rel, text, maxBytes);
      throw new Error("模拟写入后进程中断");
    };
    const error = await expectToolError(
      toolOf("edit_file").execute({ path: "a.txt", oldString: "keep", newString: "clobber" }, context),
      "write_failed",
    );
    assert.match(error.message, /已应用/);
    assert.equal(await read(dir, "a.txt"), "clobber\n");
    assert.equal(context.journal.entries.at(-1).state, "applied");

    context.workspace.writeText = originalWrite;
    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["a.txt"]);
    assert.equal(await read(dir, "a.txt"), "keep\n");
  } finally {
    context.workspace.writeText = originalWrite;
    await cleanup(dir, artifacts);
  }
});

test("撤销按倒序核验改后指纹：手工修改的文件保留现状并报冲突", async () => {
  const dir = await makeProject({ "a.txt": "one\n", "b.txt": "b0\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "one", newString: "two" }, context);
    await toolOf("edit_file").execute({ path: "b.txt", oldString: "b0", newString: "b1" }, context);
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "two", newString: "three" }, context);
    assert.equal(await read(dir, "a.txt"), "three\n");

    // 任务结束后用户手工改了 a.txt
    await fs.writeFile(path.join(dir, "a.txt"), "manual\n", "utf8");

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["b.txt"], "无冲突的文件照常恢复");
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].path, "a.txt");
    assert.match(report.conflicts[0].reason, /手动修改/);
    assert.equal(report.conflicts[0].blockedEntries, 1, "同文件更早的 1 条记录被阻断开");
    assert.equal(await read(dir, "a.txt"), "manual\n", "保留用户内容");
    assert.equal(await read(dir, "b.txt"), "b0\n");

    const aEntries = context.journal.entries.filter((entry) => entry.path === "a.txt");
    assert.equal(aEntries.length, 2);
    assert.equal(aEntries[0].state, "blocked", "更早的历史不跨过冲突回滚");
    assert.equal(aEntries[1].state, "conflict");

    // 重复撤销：不二次回滚、不覆盖用户内容
    const again = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(again.restored, []);
    assert.deepEqual(again.conflicts, []);
    assert.equal(await read(dir, "a.txt"), "manual\n");
    assert.equal(await read(dir, "b.txt"), "b0\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("撤销时文件被手工删除也报冲突并保留现状", async () => {
  const dir = await makeProject({ "a.txt": "one\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "one", newString: "two" }, context);
    await fs.rm(path.join(dir, "a.txt"));
    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 1);
    assert.match(report.conflicts[0].reason, /删除/);
    assert.equal(await exists(dir, "a.txt"), false);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("同一文件多次修改后可完整撤销，重复撤销是空操作", async () => {
  const dir = await makeProject({ "a.txt": "one\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "one", newString: "two" }, context);
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "two", newString: "three" }, context);
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "three", newString: "four" }, context);
    assert.equal(await read(dir, "a.txt"), "four\n");

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, ["a.txt"]);
    assert.equal(await read(dir, "a.txt"), "one\n");
    assert.equal(context.journal.entries.every((entry) => entry.state === "undone"), true);

    const again = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(again.restored, []);
    assert.equal(await read(dir, "a.txt"), "one\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("中途手工修改后再让 agent 连续编辑：撤销停在手工内容，不跨过它覆盖", async () => {
  const dir = await makeProject({ "a.txt": "v0\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "v0", newString: "v1" }, context);
    // 用户在两次编辑之间手工插入内容，第二次编辑基于手工内容
    await fs.writeFile(path.join(dir, "a.txt"), "manual\n", "utf8");
    await toolOf("edit_file").execute({ path: "a.txt", oldString: "manual", newString: "v2" }, context);

    const report = await context.journal.undoDetailed(context.workspace);
    // 最近一次记录返回 manual，再往前的记录期望 v1，与当前 manual 不符 → 冲突并保留
    assert.deepEqual(report.restored, ["a.txt"]);
    assert.equal(report.conflicts.length, 1);
    assert.equal(await read(dir, "a.txt"), "manual\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("中断后内容既非改前也非改后：记录标记待核验，撤销不覆盖", async () => {
  const dir = await makeProject({ "a.txt": "aaa\n" });
  const { context, artifacts } = await makeContext(dir);
  try {
    const entry = await context.journal.prepare({ rel: "a.txt", before: "aaa\n", after: "bbb\n" });
    // 模拟写入被中断：文件被写成第三种内容
    await fs.writeFile(path.join(dir, "a.txt"), "ccc\n", "utf8");
    await context.journal.settle(context.workspace, entry, new Error("模拟中断"));
    assert.equal(entry.state, "unknown");

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 1);
    assert.match(report.conflicts[0].reason, /无法确认/);
    assert.equal(await read(dir, "a.txt"), "ccc\n");
  } finally {
    await cleanup(dir, artifacts);
  }
});

async function symlink(target, linkPath) {
  try {
    await fs.symlink(target, linkPath, "dir");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
  }
}

test("真实路径校验：软链祖先 + 多级不存在的新目录不能越界", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-link-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-outside-"));
  try {
    await symlink(outside, path.join(dir, "link"));
    if (!(await exists(dir, "link"))) return; // 当前平台不允许建软链，跳过
    const workspace = await Workspace.open(dir);
    for (const rel of ["link/escape.txt", "link/newsub/escape.txt", "link/a/b/c/escape.txt"]) {
      const { abs } = await workspace.resolve(rel);
      await assert.rejects(workspace.assertRealContained(abs, rel), (error) => error.code === "path_escape");
    }
    // 真正的写入入口同样被拦，且外部目录保持干净。
    const { context } = await makeContext(dir);
    const write = toolOf("create_file");
    const blocked = await expectToolError(
      write.execute({ path: "link/newsub/escape.txt", content: "x" }, context),
      "write_failed",
    );
    assert.match(blocked.message, /路径越出项目目录/);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("真实路径校验：叶子是指向项目外的悬空软链时拒绝，不落盘", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-dangling-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-outside-"));
  try {
    await symlink(path.join(outside, "pwn.txt"), path.join(dir, "broken"));
    if (!(await fs.lstat(path.join(dir, "broken")).catch(() => null))?.isSymbolicLink()) return; // 平台不允许建软链
    const workspace = await Workspace.open(dir);
    for (const rel of ["broken", "broken/child.txt", "broken/a/b.txt"]) {
      const { abs } = await workspace.resolve(rel);
      await assert.rejects(workspace.assertRealContained(abs, rel), (error) => error.code === "path_escape");
    }
    const { context } = await makeContext(dir);
    const write = toolOf("create_file");
    const blocked = await expectToolError(write.execute({ path: "broken", content: "PWNED" }, context), "write_failed");
    assert.match(blocked.message, /路径越出项目目录|失效的符号链接/);
    await assert.rejects(
      write.execute({ path: "broken/a/b.txt", content: "PWNED" }, context),
      (error) => error.code === "write_failed" || error.code === "path_escape",
    );
    assert.deepEqual(await fs.readdir(outside), []);
    // 悬空软链夹在中间：new/broken 指向项目外，new/broken/x.txt 也不能新建。
    await fs.mkdir(path.join(dir, "new"));
    await symlink(path.join(outside, "deep", "pwn.txt"), path.join(dir, "new", "broken"));
    const mid = await workspace.resolve("new/broken/x.txt");
    await assert.rejects(workspace.assertRealContained(mid.abs, "new/broken/x.txt"), (error) => error.code === "path_escape");
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("真实路径校验：项目内的纯新目录与多级新目录可以新建", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-new-"));
  try {
    const workspace = await Workspace.open(dir);
    for (const rel of ["brand-new.txt", "new/a/b/c.txt", "中文 目录/新文件.txt"]) {
      const { abs } = await workspace.resolve(rel);
      await workspace.assertRealContained(abs, rel);
    }
    const { context } = await makeContext(dir);
    const write = toolOf("create_file");
    const created = await write.execute({ path: "new/a/b/c.txt", content: "hello" }, context);
    assert.equal(created.state, "applied");
    assert.equal(created.change, "added");
    assert.equal(await read(dir, "new/a/b/c.txt"), "hello");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("真实路径校验：正常新建与软链后读回", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-ok-"));
  try {
    const workspace = await Workspace.open(dir);
    const { abs } = await workspace.resolve("src/app.txt");
    await workspace.assertRealContained(abs, "src/app.txt");
    await fs.mkdir(path.join(dir, "src"), { recursive: true });
    await fs.writeFile(abs, "v1", "utf8");
    await workspace.assertRealContained(abs, "src/app.txt");
    // 指向项目内目录的软链保持可用。
    await symlink(path.join(dir, "src"), path.join(dir, "alias"));
    if (await exists(dir, "alias")) {
      const linked = await workspace.resolve("alias/nested/app.txt");
      await workspace.assertRealContained(linked.abs, "alias/nested/app.txt");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
