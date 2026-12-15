import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...options });
}

async function makeProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-cli-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  return dir;
}

test("tools --json 列出八项工具", () => {
  const result = runCli(["tools", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const tools = JSON.parse(result.stdout);
  assert.equal(tools.length, 8);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["create_file", "delete_file", "edit_file", "find_files", "list_dir", "read_lines", "run_command", "search"],
  );
});

test("demo 命令跑通确定性闭环", () => {
  const result = runCli(["demo", "--no-color"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /演示通过/);
  assert.match(result.stdout, /PASS 任务终态为 completed/);
  assert.match(result.stdout, /^\+ {2}return values\.reduce/m);
});

test("run 命令用脚本模型完成修改与检查", async () => {
  const project = await makeProject({
    "value.txt": "value: 1\n",
    "check.mjs": `import { readFileSync } from "node:fs";\nif (!readFileSync("value.txt", "utf8").includes("value: 2")) process.exit(1);\nconsole.log("value ok");\n`,
  });
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-cli-work-"));
  const scriptPath = path.join(workdir, "script.json");
  const checksPath = path.join(workdir, "checks.json");
  try {
    await fs.writeFile(
      scriptPath,
      JSON.stringify([
        { text: "读取文件。", toolCalls: [{ name: "read_lines", arguments: { path: "value.txt", startLine: 1 } }] },
        {
          text: "修改数值。",
          toolCalls: [
            { name: "edit_file", arguments: { path: "value.txt", oldString: "value: 1", newString: "value: 2" } },
          ],
        },
        {
          text: "运行检查。",
          toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["check.mjs"] } }],
        },
        { text: "完成。" },
      ]),
      "utf8",
    );
    await fs.writeFile(
      checksPath,
      JSON.stringify([{ name: "value-check", command: "node", args: ["check.mjs"] }]),
      "utf8",
    );

    const result = runCli([
      "run",
      "--project",
      project,
      "--prompt",
      "把 value.txt 的值改为 2 并验证",
      "--model",
      "scripted",
      "--script",
      scriptPath,
      "--checks",
      checksPath,
      "--allow-command",
      "node",
      "--no-color",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^\+value: 2$/m);
    assert.match(result.stdout, /状态 completed/);
    assert.match(result.stdout, /PASS value-check/);
    assert.equal(await fs.readFile(path.join(project, "value.txt"), "utf8"), "value: 2\n");
  } finally {
    await fs.rm(project, { recursive: true, force: true });
    await fs.rm(workdir, { recursive: true, force: true });
  }
});

test("缺少提示时返回参数错误退出码", () => {
  const result = runCli(["run", "--project", os.tmpdir()]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /缺少任务提示/);
});

test("未知参数返回参数错误退出码", () => {
  const result = runCli(["demo", "--unknown-flag"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /未知参数/);
});

test("replay 用独立进程回放 run --json 的协议事件", async (t) => {
  const project = await makeProject({ "script.json": JSON.stringify([{ text: "回放验收。" }]) });
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const file = path.join(project, "run output.jsonl");
  const run = runCli([
    "run", "-p", project, "--prompt", "输出一条消息",
    "--script", path.join(project, "script.json"),
    "--artifacts-dir", path.join(project, "artifacts"), "--json",
  ]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\n$/);
  const lines = run.stdout.trimEnd().split("\n");
  const result = JSON.parse(lines.pop());
  const events = lines.map((line) => JSON.parse(line));
  assert.ok(events.length > 2);
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
  assert.equal(events.at(-1).type, "terminal");
  assert.equal(result.task.status, "completed");
  assert.equal(result.task.id, events[0].taskId);
  assert.equal(result.seq, undefined);

  await fs.writeFile(file, run.stdout);
  const assertReplay = (expected, ...args) => {
    const replay = runCli(["replay", "--file", file, ...args]);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(replay.stderr, "");
    assert.equal(replay.stdout, expected);
  };
  const allEvents = lines.join("\n") + "\n";
  assertReplay(allEvents);
  assertReplay(allEvents, "--after-seq", "0");
  assertReplay(lines.slice(1).join("\n") + "\n", "--after-seq", "1");
  assertReplay("", "--after-seq", String(events.at(-1).seq));
  assertReplay("", "--after-seq", String(events.at(-1).seq + 1));

  // 中断时可能只有事件前缀，且最后一条完整事件没有换行。
  const prefix = lines.slice(0, 2);
  await fs.writeFile(file, prefix.join("\n"));
  assertReplay(prefix.join("\n") + "\n");
});

test("replay 将读取、格式与游标错误报告给 stderr", async (t) => {
  const project = await makeProject({});
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  const file = path.join(project, "run.jsonl");
  const assertError = (status, diagnostic, ...args) => {
    const replay = runCli(["replay", ...args]);
    assert.equal(replay.status, status, replay.stderr);
    assert.equal(replay.stdout, "");
    assert.match(replay.stderr, diagnostic);
  };

  assertError(2, /缺少 --file/);
  assertError(1, /无法读取回放文件.*run\.jsonl/, "--file", file);
  for (const args of [
    ["--after-seq"], ["--after-seq="], ["--after-seq", "-1"],
    ["--after-seq", "1.5"], ["--after-seq", "NaN"],
    ["--after-seq", "0x10"], ["--after-seq", "9007199254740992"],
  ]) {
    assertError(2, /--after-seq.*非负十进制安全整数/, "--file", file, ...args);
  }

  await fs.writeFile(file, "");
  assertError(1, /没有事件/, "--file", file);

  const event = { taskId: "task", seq: 2, at: "2026-01-01T00:00:00Z", type: "status", data: { status: "running" } };
  const first = JSON.stringify(event);
  for (const [second, diagnostic] of [
    ["{broken", /第 2 行.*合法 JSON/],
    ["[]", /第 2 行.*JSON 对象/],
    [JSON.stringify({ seq: 3 }), /第 2 行.*事件字段/],
    ...[undefined, 0, -1, 1, 2, 2.5, "3", 9007199254740992].map((seq) => [
      JSON.stringify({ ...event, seq }),
      /第 2 行.*事件 seq/,
    ]),
  ]) {
    await fs.writeFile(file, `${first}\n${second}\n`);
    assertError(1, diagnostic, "--file", file);
  }
  const second = JSON.stringify({ ...event, seq: 3, type: "text_delta", data: { text: "PLACEHOLDER" } });
  const [before, after] = second.split("PLACEHOLDER");
  await fs.writeFile(file, Buffer.concat([
    Buffer.from(`${first}\n${before}`), Buffer.from([0xff]), Buffer.from(`${after}\n`),
  ]));
  assertError(1, /第 2 行.*UTF-8/, "--file", file);
  assertError(1, /第 2 行.*UTF-8/, "--file", file, "--after-seq", "3");
});
