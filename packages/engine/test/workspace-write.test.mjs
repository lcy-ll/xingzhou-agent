import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { Workspace } from "../dist/index.js";
import { cleanup, makeContext, makeProject, read } from "./helpers.mjs";

const maxBytes = 1024;

async function openProject(t, files = {}) {
  const dir = await makeProject(files);
  t.after(() => cleanup(dir));
  return Workspace.open(dir);
}

function mockFs(t, method, replacement) {
  const mock = t.mock.method(fs, method, replacement);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test("writeText 新建、重写、按 UTF-8 字节计数，保留普通权限位", async (t) => {
  const workspace = await openProject(t);
  const rel = "nested/new.txt";
  const abs = path.join(workspace.root, rel);
  await assert.rejects(workspace.writeText(rel, "行舟", 5), { code: "file_too_large" });
  assert.deepEqual(await fs.readdir(workspace.root), []);

  assert.deepEqual(await workspace.writeText(rel, "行舟", 6), { abs, bytes: 6 });
  assert.deepEqual(await workspace.readText(rel, 6), { abs, bytes: 6, text: "行舟" });
  if (process.platform !== "win32") await fs.chmod(abs, 0o751);

  assert.deepEqual(await workspace.writeText(rel, "改", maxBytes), { abs, bytes: 3 });
  assert.equal(await read(workspace.root, rel), "改");
  if (process.platform !== "win32") assert.equal((await fs.stat(abs)).mode & 0o777, 0o751);
  assert.deepEqual(await fs.readdir(path.dirname(abs)), ["new.txt"]);
});

for (const phase of ["writeFile", "sync", "close", "rename"]) {
  test(`writeText 在 ${phase} 失败时保留原文件并清理暂存`, async (t) => {
    const workspace = await openProject(t, { "target.txt": "原始内容" });
    const target = path.join(workspace.root, "target.txt");
    const original = await fs.stat(target);
    const open = fs.open;
    const rename = fs.rename;
    const failure = Object.assign(new Error(`模拟 ${phase} 失败`), { code: "EIO" });
    let temporary;
    let handle;

    mockFs(t, "open", async (file, flags, mode) => {
      assert.equal(path.dirname(file), workspace.root);
      assert.notEqual(file, target);
      assert.equal(flags, "wx");
      temporary = file;
      handle = await open(file, flags, mode);
      if (phase === "writeFile") {
        handle.writeFile = async () => {
          await handle.write("半截", undefined, "utf8");
          assert.equal(await fs.readFile(temporary, "utf8"), "半截");
          throw failure;
        };
      } else if (phase === "sync") {
        handle.sync = async () => { throw failure; };
      } else if (phase === "close") {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          throw failure;
        };
      }
      return handle;
    });
    let renames = 0;
    mockFs(t, "rename", async (from, to) => {
      renames++;
      assert.equal(from, temporary);
      assert.equal(to, target);
      assert.equal(handle.fd, -1);
      assert.equal(await fs.readFile(temporary, "utf8"), "完整的新内容");
      if (phase === "rename") throw failure;
      return rename(from, to);
    });

    await assert.rejects(workspace.writeText("target.txt", "完整的新内容", maxBytes), (error) => error === failure);
    assert.equal(handle.fd, -1);
    assert.equal(renames, phase === "rename" ? 1 : 0);
    assert.equal(await fs.readFile(target, "utf8"), "原始内容");
    assert.equal((await fs.stat(target)).ino, original.ino);
    assert.deepEqual(await fs.readdir(workspace.root), ["target.txt"]);
  });
}

test("writeText 独占打开失败时保留已占用的暂存名，也不创建目标", async (t) => {
  const workspace = await openProject(t);
  const open = fs.open;
  let occupied;
  mockFs(t, "open", async (file, flags, mode) => {
    occupied = file;
    await fs.writeFile(file, "已有内容", { flag: "wx" });
    return open(file, flags, mode);
  });

  await assert.rejects(workspace.writeText("new.txt", "新内容", maxBytes), { code: "EEXIST" });
  assert.equal(await fs.readFile(occupied, "utf8"), "已有内容");
  assert.deepEqual(await fs.readdir(workspace.root), [path.basename(occupied)]);
});

test("writeText 通过项目内软链更新指向的文件并保留保护目录约束", {
  skip: process.platform === "win32" && "创建软链接需要额外权限",
}, async (t) => {
  const workspace = await openProject(t, { "src/a.txt": "原文", ".git/config": "保护" });
  const abs = path.join(workspace.root, "file-link");
  await fs.symlink("src/a.txt", abs);
  await fs.symlink("src", path.join(workspace.root, "dir-link"), "dir");
  await fs.symlink(".git", path.join(workspace.root, "protected-link"), "dir");

  assert.deepEqual(await workspace.writeText("file-link", "更新", maxBytes), { abs, bytes: 6 });
  assert.equal(await fs.readlink(abs), "src/a.txt");
  assert.equal((await workspace.readText("file-link", maxBytes)).text, "更新");
  assert.equal(await read(workspace.root, "src/a.txt"), "更新");
  await workspace.writeText("dir-link/nested/b.txt", "新增", maxBytes);
  assert.equal(await read(workspace.root, "src/nested/b.txt"), "新增");
  for (const rel of [".git/config", "dir-link/../.git/config", "protected-link/config", "protected-link/new/a.txt"]) {
    await assert.rejects(workspace.writeText(rel, "禁止", maxBytes), { code: "write_denied" });
  }
  assert.equal(await read(workspace.root, ".git/config"), "保护");
  assert.deepEqual(await fs.readdir(path.join(workspace.root, ".git")), ["config"]);
});

test("edit_file 在 writeText 替换目标前已持久化 FileJournal 快照", async (t) => {
  const workspace = await openProject(t, { "target.txt": "原文" });
  const { context, artifacts, tool } = await makeContext(workspace.root);
  t.after(() => cleanup(artifacts));
  const target = path.join(workspace.root, "target.txt");
  const rename = fs.rename;
  let snapshotChecked = false;
  mockFs(t, "rename", async (from, to) => {
    if (to === target && !snapshotChecked) {
      const manifest = JSON.parse(await read(artifacts, "backup/journal.json"));
      assert.equal(manifest.entries[0].state, "pending");
      assert.equal(await read(artifacts, "backup/001-target.txt"), "原文");
      assert.equal(await fs.readFile(to, "utf8"), "原文");
      assert.equal(await fs.readFile(from, "utf8"), "改文");
      snapshotChecked = true;
    }
    return rename(from, to);
  });

  const result = await tool("edit_file").execute({ path: "target.txt", oldString: "原", newString: "改" }, context);
  assert.equal(result.state, "applied");
  assert.equal(snapshotChecked, true);
  assert.equal(await fs.readFile(target, "utf8"), "改文");
  assert.deepEqual((await context.journal.undoDetailed(workspace)).restored, ["target.txt"]);
  assert.equal(await fs.readFile(target, "utf8"), "原文");
  assert.deepEqual(await fs.readdir(workspace.root), ["target.txt"]);
});
