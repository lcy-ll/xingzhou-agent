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

test("tools --json 列出六项工具", () => {
  const result = runCli(["tools", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const tools = JSON.parse(result.stdout);
  assert.equal(tools.length, 6);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ["create_file", "edit_file", "list_dir", "read_lines", "run_command", "search"],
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
