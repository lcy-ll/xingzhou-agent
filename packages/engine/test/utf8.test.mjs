import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expectToolError, makeContext, makeProject, cleanup } from "./helpers.mjs";

function readBytes(dir, rel) {
  return fs.readFile(path.join(dir, rel));
}

async function writeBytes(dir, rel, bytes) {
  await fs.writeFile(path.join(dir, rel), Buffer.from(bytes));
}

function assertBytes(actual, expected, message) {
  assert.ok(
    actual.equals(expected),
    `${message}：实际 ${actual.toString("hex")}，期望 ${expected.toString("hex")}`,
  );
}

test("edit_file 拒绝无法无损解码的 UTF-8 原件，字节保持不变", async () => {
  const dir = await makeProject({});
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const original = Buffer.from([0x61, 0xff]);
    await writeBytes(dir, "a.txt", original);

    const error = await expectToolError(
      tool("edit_file").execute({ path: "a.txt", oldString: "a", newString: "b" }, context),
      "invalid_utf8",
    );
    assert.match(error.message, /UTF-8/);
    assertBytes(await readBytes(dir, "a.txt"), original, "原字节应保持不变");
    assert.equal(context.journal.entries.length, 0, "拒绝后不应留下改动记录");

    // 只读文本工具同样拒绝，而不是用 U+FFFD 替换后继续
    await expectToolError(tool("read_lines").execute({ path: "a.txt" }, context), "invalid_utf8");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("create_file overwrite 拒绝非 UTF-8 原件，不覆盖任何字节", async () => {
  const dir = await makeProject({});
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    const original = Buffer.from([0x61, 0xff]);
    await writeBytes(dir, "a.txt", original);

    await expectToolError(
      tool("create_file").execute({ path: "a.txt", content: "clobber\n", overwrite: true }, context),
      "invalid_utf8",
    );
    assertBytes(await readBytes(dir, "a.txt"), original, "原字节应保持不变");
    assert.equal(context.journal.entries.length, 0);
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("合法 U+FFFD 与 UTF-8 BOM 可以无损编辑并撤销回原字节", async () => {
  const dir = await makeProject({});
  const { context, artifacts, tool } = await makeContext(dir);
  const bom = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]);
  const replacement = Buffer.from([0xef, 0xbf, 0xbd, 0x61, 0x0a]);
  try {
    await writeBytes(dir, "bom.txt", bom);
    await writeBytes(dir, "fffd.txt", replacement);

    await tool("edit_file").execute({ path: "bom.txt", oldString: "a", newString: "b" }, context);
    await tool("edit_file").execute({ path: "fffd.txt", oldString: "a", newString: "b" }, context);

    assertBytes(
      await readBytes(dir, "bom.txt"),
      Buffer.from([0xef, 0xbb, 0xbf, 0x62, 0x0a]),
      "BOM 必须保留",
    );
    assertBytes(
      await readBytes(dir, "fffd.txt"),
      Buffer.from([0xef, 0xbf, 0xbd, 0x62, 0x0a]),
      "合法 U+FFFD 必须原样保留",
    );

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(new Set(report.restored), new Set(["bom.txt", "fffd.txt"]));
    assert.deepEqual(report.conflicts, []);
    assertBytes(await readBytes(dir, "bom.txt"), bom, "撤销后应恢复 BOM 原字节");
    assertBytes(await readBytes(dir, "fffd.txt"), replacement, "撤销后应恢复 U+FFFD 原字节");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("撤销时当前内容被改成非 UTF-8：报告冲突并原样保留字节", async () => {
  const dir = await makeProject({ "a.txt": "a\n" });
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    await tool("edit_file").execute({ path: "a.txt", oldString: "a", newString: "b" }, context);
    const entry = context.journal.entries.at(-1);
    assert.equal(entry.state, "applied");

    const tampered = Buffer.from([0x61, 0xff]);
    await writeBytes(dir, "a.txt", tampered);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].path, "a.txt");
    assert.match(report.conflicts[0].reason, /UTF-8|无损/);
    assert.equal(report.conflicts[0].expectedHash, entry.afterHash);
    assertBytes(await readBytes(dir, "a.txt"), tampered, "冲突时不能把非 UTF-8 内容改成别的字节");
    assert.equal(entry.state, "conflict");

    // 重复撤销不再动作，字节仍然原样
    const again = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(again.restored, []);
    assertBytes(await readBytes(dir, "a.txt"), tampered, "重复撤销后字节仍应保持不变");
  } finally {
    await cleanup(dir, artifacts);
  }
});

test("新增文件被改成非 UTF-8 后撤销报冲突，不删除也不改写", async () => {
  const dir = await makeProject({});
  const { context, artifacts, tool } = await makeContext(dir);
  try {
    await tool("create_file").execute({ path: "new.txt", content: "x\n" }, context);
    const entry = context.journal.entries.at(-1);
    assert.equal(entry.change, "added");

    const tampered = Buffer.from([0x78, 0xff]);
    await writeBytes(dir, "new.txt", tampered);

    const report = await context.journal.undoDetailed(context.workspace);
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].path, "new.txt");
    assertBytes(await readBytes(dir, "new.txt"), tampered, "新增文件也不得被误删或改写");
    assert.equal(entry.state, "conflict");
  } finally {
    await cleanup(dir, artifacts);
  }
});
