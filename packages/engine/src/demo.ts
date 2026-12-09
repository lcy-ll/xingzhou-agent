import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { TaskEvent } from "@xingzhou/protocol";
import { startTask } from "./engine.js";
import { ScriptedModelAdapter, type ScriptedTurn } from "./model/scripted.js";
import type { CheckSpec, RunTaskResult } from "./types.js";

const MATH_JS = `export function sum(values) {
  return values.reduce((total, value) => total - value, 0);
}

export function average(values) {
  if (values.length === 0) {
    throw new Error("average of empty list");
  }
  return sum(values) / values.length;
}
`;

const CHECK_MJS = `import assert from "node:assert/strict";
import { average, sum } from "../src/math.js";

assert.equal(sum([1, 2, 3]), 6, "sum([1,2,3]) 应为 6");
assert.equal(average([2, 4, 6]), 4, "average([2,4,6]) 应为 4");
console.log("unit checks passed");
`;

const PACKAGE_JSON = `{
  "name": "xingzhou-demo-project",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node test/check.mjs"
  }
}
`;

const README_MD = `# 演示项目

一个最小 Node.js 模块，用于验证行舟 Agent 的定位、修改、验证与 diff 闭环。

- \`src/math.js\`：求和与平均值实现
- \`test/check.mjs\`：断言脚本，可用 \`node test/check.mjs\` 运行
`;

/** 演示用脚本模型：定位 → 读取 → （一次非法参数）→ 重试 → 编辑 → 运行测试 → 收尾。 */
export function demoScript(): ScriptedTurn[] {
  return [
    {
      text: "先查看项目结构，确认测试与实现文件的位置。",
      toolCalls: [{ name: "list_dir", arguments: { path: ".", depth: 2 } }],
    },
    {
      text: "搜索 reduce，定位求和实现。",
      toolCalls: [{ name: "search", arguments: { pattern: "reduce", path: "src", context: 1 } }],
    },
    {
      text: "读取实现文件（这次故意传了非法行号，用于验证参数校验会拦住执行）。",
      toolCalls: [{ name: "read_lines", arguments: { path: "src/math.js", startLine: 0 } }],
    },
    {
      text: "行号必须从 1 开始，重试读取。",
      toolCalls: [{ name: "read_lines", arguments: { path: "src/math.js", startLine: 1, endLine: 30 } }],
    },
    {
      text: "求和使用了减法，改成加法。",
      toolCalls: [
        {
          name: "edit_file",
          arguments: { path: "src/math.js", oldString: "total - value", newString: "total + value" },
        },
      ],
    },
    {
      text: "运行测试脚本验证修复。",
      toolCalls: [
        {
          name: "run_command",
          arguments: { command: "node", args: ["test/check.mjs"], purpose: "验证求和修复" },
        },
      ],
    },
    {
      text: "已修复 src/math.js 的求和 bug：把 reduce 中的减法改为加法；测试脚本已运行通过。",
      finishReason: "stop",
    },
  ];
}

export const DEMO_CHECKS: CheckSpec[] = [
  { name: "syntax", command: "node", args: ["--check", "src/math.js"], required: true },
  { name: "unit-tests", command: "node", args: ["test/check.mjs"], required: true },
];

export interface DemoAssertion {
  name: string;
  passed: boolean;
  detail: string;
}

export interface DemoOptions {
  /** 保留临时项目与产物目录，便于人工检查 */
  keep?: boolean;
  /** 指定演示项目目录（默认新建临时目录） */
  dir?: string;
  onEvent?: (event: TaskEvent) => void;
  /** 跳过撤销验证 */
  skipUndo?: boolean;
}

export interface DemoResult {
  projectDir: string;
  artifactsDir: string;
  backupDir: string;
  result: RunTaskResult;
  assertions: DemoAssertion[];
  passed: boolean;
  undone: string[];
  cleanedUp: boolean;
}

async function writeProject(projectDir: string): Promise<void> {
  await fs.mkdir(path.join(projectDir, "src"), { recursive: true });
  await fs.mkdir(path.join(projectDir, "test"), { recursive: true });
  await fs.writeFile(path.join(projectDir, "package.json"), PACKAGE_JSON, "utf8");
  await fs.writeFile(path.join(projectDir, "README.md"), README_MD, "utf8");
  await fs.writeFile(path.join(projectDir, "src", "math.js"), MATH_JS, "utf8");
  await fs.writeFile(path.join(projectDir, "test", "check.mjs"), CHECK_MJS, "utf8");
}

/**
 * 可确定性演示：临时项目 + 脚本模型，无网络与密钥，
 * 走完 定位 → 修改 → 验证 → diff → 撤销 的闭环，并自检关键验收点。
 */
export async function runDemo(options: DemoOptions = {}): Promise<DemoResult> {
  const demoId = `demo_${Date.now().toString(36)}`;
  const projectDir = path.resolve(options.dir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-demo-"))));
  const artifactsDir = path.join(os.tmpdir(), "xingzhou-demo-artifacts", demoId);
  await writeProject(projectDir);

  const model = new ScriptedModelAdapter(demoScript(), {
    chunkSize: 24,
    usage: { inputTokens: 640, outputTokens: 128 },
  });

  const session = startTask({
    projectDir,
    prompt: "test/check.mjs 的平均值断言失败：sum 的结果不对。请定位 src/math.js 的求和实现，修复后运行测试验证。",
    model,
    checks: DEMO_CHECKS,
    authorization: { allowedCommands: ["node"] },
    artifactsDir,
    onEvent: options.onEvent,
  });

  const result = await session.done;
  const assertions: DemoAssertion[] = [];
  const check = (name: string, passed: boolean, detail: string) => {
    assertions.push({ name, passed, detail });
  };

  const fixedSource = await fs.readFile(path.join(projectDir, "src", "math.js"), "utf8");
  const modifiedEntry = result.journal.find((entry) => entry.change === "modified");
  const backupText = modifiedEntry?.backupPath
    ? await fs.readFile(modifiedEntry.backupPath, "utf8").catch(() => "")
    : "";
  const eventTypes = new Set<string>(result.events.map((event) => event.type));
  const requiredTypes = [
    "status",
    "text_delta",
    "tool_started",
    "tool_result",
    "file_changed",
    "check_result",
    "usage",
    "terminal",
  ];
  const missingTypes = requiredTypes.filter((type) => !eventTypes.has(type));
  const searchMatch = result.events.some((event) => {
    if (event.type !== "tool_result") return false;
    const output = event.data.output as { matches?: Array<{ path: string; line: number }> } | undefined;
    return Boolean(output?.matches?.some((match) => match.path === "src/math.js" && match.line === 2));
  });
  const validationRejected = result.events.some(
    (event) =>
      event.type === "tool_result" &&
      typeof event.data.error === "string" &&
      event.data.error.includes("参数校验失败"),
  );
  const diffText = result.diff.map((file) => file.diff).join("\n");
  const toolCallIds = new Set(
    result.events.flatMap((event) =>
      event.type === "tool_started" ? [event.data.toolCallId] : [],
    ),
  );
  const toolResultIds = new Set(
    result.events.flatMap((event) =>
      event.type === "tool_result" ? [event.data.toolCallId] : [],
    ),
  );
  const unpairedCalls = [...toolCallIds].filter((id) => !toolResultIds.has(id));
  const seqs = result.events.map((event) => event.seq);
  const monotonic = seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]);

  check("任务终态为 completed", result.task.status === "completed", `status=${result.task.status}`);
  check(
    "两项检查均通过",
    result.checks.length === 2 && result.checks.every((item) => item.passed),
    result.checks.map((item) => `${item.name}:${item.passed ? "通过" : "失败"}`).join(", ") || "无检查",
  );
  check(
    "diff 显示减法改加法",
    diffText.includes("-  return values.reduce((total, value) => total - value, 0);") &&
      diffText.includes("+  return values.reduce((total, value) => total + value, 0);"),
    `diff ${result.diff.length} 个文件`,
  );
  check("文件已修复", fixedSource.includes("total + value"), "src/math.js 含 total + value");
  check(
    "修改前原内容已备份",
    modifiedEntry !== undefined && backupText.includes("total - value"),
    modifiedEntry?.backupPath ?? "无备份记录",
  );
  check("协议事件类型齐全", missingTypes.length === 0, missingTypes.join(", ") || requiredTypes.join(", "));
  check(
    "每次 tool_started 都有 tool_result",
    toolCallIds.size > 0 && unpairedCalls.length === 0,
    `调用 ${toolCallIds.size} 次，未配对 ${unpairedCalls.length} 次`,
  );
  check("search 返回 文件:行 位置", searchMatch, "src/math.js:2");
  check("非法参数被拒且未执行", validationRejected, "存在 tool_result 参数校验失败");
  check("事件 seq 单调递增", monotonic, `共 ${seqs.length} 个事件`);

  let undone: string[] = [];
  if (!options.skipUndo) {
    undone = await session.undo();
    const restored = await fs.readFile(path.join(projectDir, "src", "math.js"), "utf8");
    check(
      "撤销恢复原内容",
      restored.includes("total - value") && undone.includes("src/math.js"),
      `撤销 ${undone.length} 个文件`,
    );
  }

  const passed = assertions.every((item) => item.passed);
  const cleanedUp = !options.keep;
  if (cleanedUp && options.dir === undefined) {
    await fs.rm(projectDir, { recursive: true, force: true });
    await fs.rm(artifactsDir, { recursive: true, force: true });
  }

  return {
    projectDir,
    artifactsDir,
    backupDir: result.backupDir,
    result,
    assertions,
    passed,
    undone,
    cleanedUp,
  };
}
