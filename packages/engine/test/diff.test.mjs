import test from "node:test";
import assert from "node:assert/strict";
import { createUnifiedDiff, diffFromJournal } from "../dist/index.js";

const before = "line1\nline2\nline3\nline4\nline5\n";

test("修改单行时输出上下文与 +/- 行", () => {
  const after = "line1\nline2\nchanged\nline4\nline5\n";
  const diff = createUnifiedDiff("src/a.txt", before, after);
  assert.match(diff, /^--- a\/src\/a\.txt$/m);
  assert.match(diff, /^\+\+\+ b\/src\/a\.txt$/m);
  assert.match(diff, /^@@ -1,5 \+1,5 @@$/m);
  assert.match(diff, /^-line3$/m);
  assert.match(diff, /^\+changed$/m);
  assert.doesNotMatch(diff, /^-line1$/m);
});

test("新增文件使用 /dev/null 头", () => {
  const diff = createUnifiedDiff("new.txt", null, "hello\n");
  assert.match(diff, /^--- \/dev\/null$/m);
  assert.match(diff, /^\+\+\+ b\/new\.txt$/m);
  assert.match(diff, /^\+hello$/m);
});

test("删除文件使用 /dev/null 头", () => {
  const diff = createUnifiedDiff("gone.txt", "bye\n", null);
  assert.match(diff, /^\+\+\+ \/dev\/null$/m);
  assert.match(diff, /^-bye$/m);
});

test("内容一致时返回空 diff", () => {
  assert.equal(createUnifiedDiff("same.txt", before, before), "");
});

test("多处修改合并为独立 hunk", () => {
  const lines = Array.from({ length: 30 }, (_, index) => `line${index + 1}`);
  const changed = [...lines];
  changed[2] = "changed3";
  changed[27] = "changed28";
  const diff = createUnifiedDiff("big.txt", `${lines.join("\n")}\n`, `${changed.join("\n")}\n`);
  const hunks = diff.split("\n").filter((line) => line.startsWith("@@"));
  assert.equal(hunks.length, 2);
  assert.match(diff, /^-line3$/m);
  assert.match(diff, /^\+changed28$/m);
});

test("diffFromJournal 输出单文件净 diff", () => {
  const files = diffFromJournal([{ path: "a.txt", before: "one\n", after: "three\n" }]);
  assert.equal(files.length, 1);
  assert.match(files[0].diff, /^-one$/m);
  assert.match(files[0].diff, /^\+three$/m);
});
