import test from "node:test";
import assert from "node:assert/strict";
import {
  OpenAICompatibleModelAdapter,
  ScriptedModelAdapter,
  runDemo,
  runTaskNow,
  startTask,
} from "../dist/index.js";
import { cleanup, makeProject, read } from "./helpers.mjs";

const CALC = `export function add(a, b) {
  return a - b;
}
`;

const CHECK = `import { add } from "./calc.mjs";

if (add(2, 3) !== 5) {
  console.error("add(2,3) !== 5");
  process.exit(1);
}
console.log("calc ok");
`;

function projectFiles() {
  return { "calc.mjs": CALC, "check.mjs": CHECK };
}

function fullScript() {
  return [
    { text: "查看项目。", toolCalls: [{ name: "list_dir", arguments: { path: ".", depth: 1 } }] },
    { text: "搜索减号。", toolCalls: [{ name: "search", arguments: { pattern: "a - b" } }] },
    {
      text: "读取实现。",
      toolCalls: [{ name: "read_lines", arguments: { path: "calc.mjs", startLine: 1 } }],
    },
    {
      text: "改为加法。",
      toolCalls: [
        { name: "edit_file", arguments: { path: "calc.mjs", oldString: "a - b", newString: "a + b" } },
      ],
    },
    {
      text: "运行验证。",
      toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["check.mjs"] } }],
    },
    { text: "修复完成。" },
  ];
}

test("Agent 循环走通 定位 → 修改 → 验证 → diff", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const model = new ScriptedModelAdapter(fullScript(), { chunkSize: 10, usage: { inputTokens: 10, outputTokens: 5 } });
    const result = await runTaskNow({
      projectDir: dir,
      prompt: "修复 calc.mjs 的加法错误并验证",
      model,
      checks: [{ name: "check", command: "node", args: ["check.mjs"] }],
      authorization: { allowedCommands: ["node"] },
    });

    assert.equal(result.task.status, "completed");
    assert.equal(result.checks.length, 1);
    assert.equal(result.checks[0].passed, true);
    assert.equal(result.diff.length, 1);
    assert.match(result.diff[0].diff, /^-  return a - b;$/m);
    assert.match(result.diff[0].diff, /^\+  return a \+ b;$/m);
    assert.equal(await read(dir, "calc.mjs"), CALC.replace("a - b", "a + b"));

    const types = result.events.map((event) => event.type);
    for (const type of ["status", "text_delta", "tool_started", "tool_result", "file_changed", "check_result", "usage", "terminal"]) {
      assert.ok(types.includes(type), `缺少事件 ${type}`);
    }
    assert.equal(types.at(-1), "terminal");
    assert.equal(result.events.at(-1).data.status, "completed");
    assert.equal(result.usage.inputTokens, 60);
    assert.equal(result.journal.length, 1);
    assert.equal(result.task.status, "completed");

    const undone = await result.undo();
    assert.deepEqual(undone, ["calc.mjs"]);
    assert.equal(await read(dir, "calc.mjs"), CALC);
  } finally {
    await cleanup(dir);
  }
});

test("参数校验失败的调用不会执行工具", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const model = new ScriptedModelAdapter([
      {
        text: "故意用非法行号读取。",
        toolCalls: [{ name: "read_lines", arguments: { path: "calc.mjs", startLine: 0 } }],
      },
      { text: "重试。", toolCalls: [{ name: "read_lines", arguments: { path: "calc.mjs", startLine: 1 } }] },
      { text: "完成。" },
    ]);
    const result = await runTaskNow({ projectDir: dir, prompt: "读取文件", model });

    assert.equal(result.task.status, "completed");
    const results = result.events.filter((event) => event.type === "tool_result");
    assert.equal(results.length, 2);
    assert.match(results[0].data.error, /参数校验失败，工具未执行/);
    assert.ok(results[1].data.output.content.includes("export function add"));
    assert.equal(result.events.filter((event) => event.type === "file_changed").length, 0);
  } finally {
    await cleanup(dir);
  }
});

test("未授权命令被拒绝并回传给模型", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const model = new ScriptedModelAdapter([
      {
        text: "尝试运行测试。",
        toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["check.mjs"] } }],
      },
      { text: "无法执行，需要用户授权。" },
    ]);
    const result = await runTaskNow({ projectDir: dir, prompt: "运行测试", model });
    assert.equal(result.task.status, "completed");
    const failure = result.events.find((event) => event.type === "tool_result" && event.data.error);
    assert.ok(failure);
    assert.match(failure.data.error, /未授权/);
  } finally {
    await cleanup(dir);
  }
});

test("取消运行中的命令会让任务进入 cancelled", async () => {
  const dir = await makeProject({ ...projectFiles(), "sleep.mjs": "setTimeout(() => {}, 5000);\n" });
  try {
    const model = new ScriptedModelAdapter([
      {
        text: "运行一个长任务。",
        toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["sleep.mjs"] } }],
      },
      { text: "不应到达这里。" },
    ]);
    const session = startTask({
      projectDir: dir,
      prompt: "运行长任务",
      model,
      authorization: { allowedCommands: ["node"] },
    });
    setTimeout(() => session.cancel("测试取消"), 250);

    const result = await session.done;
    assert.equal(result.task.status, "cancelled");
    const terminal = result.events.at(-1);
    assert.equal(terminal.type, "terminal");
    assert.equal(terminal.data.status, "cancelled");
  } finally {
    await cleanup(dir);
  }
});

test("maxSteps 用尽时任务失败并给出原因", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const model = new ScriptedModelAdapter([
      { text: "步骤一", toolCalls: [{ name: "list_dir", arguments: { path: "." } }] },
    ]);
    const result = await runTaskNow({ projectDir: dir, prompt: "循环", model, maxSteps: 1 });
    assert.equal(result.task.status, "failed");
    const terminal = result.events.at(-1);
    assert.equal(terminal.type, "terminal");
    assert.equal(terminal.data.status, "failed");
    assert.match(terminal.data.error, /最大步数/);
  } finally {
    await cleanup(dir);
  }
});

test("检查失败会把任务标记为 failed", async () => {
  const dir = await makeProject({ ...projectFiles(), "fail.mjs": "console.error('boom');\nprocess.exit(1);\n" });
  try {
    const model = new ScriptedModelAdapter([{ text: "完成。" }]);
    const result = await runTaskNow({
      projectDir: dir,
      prompt: "只做检查",
      model,
      checks: [{ name: "must-fail", command: "node", args: ["fail.mjs"] }],
      authorization: { allowedCommands: ["node"] },
    });
    assert.equal(result.task.status, "failed");
    assert.equal(result.checks[0].passed, false);
    assert.match(result.events.at(-1).data.error, /检查未通过/);
  } finally {
    await cleanup(dir);
  }
});

test("脚本适配器把工具参数拆成多个增量", async () => {
  const model = new ScriptedModelAdapter(
    [{ toolCalls: [{ name: "read_lines", arguments: { path: "a.txt", startLine: 1 } }] }],
    { chunkSize: 6 },
  );
  const events = [];
  for await (const event of model.stream({ messages: [], tools: [] })) {
    events.push(event);
  }
  const deltas = events.filter((event) => event.type === "tool_call_arguments_delta");
  assert.ok(deltas.length > 1, `参数应被拆成多段，实际 ${deltas.length} 段`);
  assert.equal(deltas.map((event) => event.delta).join(""), JSON.stringify({ path: "a.txt", startLine: 1 }));
  assert.equal(events.at(-1).type, "finish");
});

test("OpenAI 兼容适配器缺少密钥时给出明确错误", async () => {
  const previous = process.env.XINGZHOU_MODEL_API_KEY;
  delete process.env.XINGZHOU_MODEL_API_KEY;
  try {
    const adapter = new OpenAICompatibleModelAdapter({ model: "test-model" });
    const drain = async () => {
      for await (const _event of adapter.stream({ messages: [], tools: [] })) {
        // 不会产生事件
      }
    };
    await assert.rejects(drain, /缺少模型 API Key/);
  } finally {
    if (previous !== undefined) process.env.XINGZHOU_MODEL_API_KEY = previous;
  }
});

test("内置演示自检全部通过", async () => {
  const demo = await runDemo();
  const failed = demo.assertions.filter((assertion) => !assertion.passed);
  assert.deepEqual(failed, [], `未通过断言：${failed.map((item) => item.name).join("、")}`);
  assert.equal(demo.passed, true);
  assert.equal(demo.result.task.status, "completed");
});

test("任务结果暴露撤销冲突明细，手工改动被保留", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const model = new ScriptedModelAdapter(fullScript());
    const result = await runTaskNow({
      projectDir: dir,
      prompt: "修复 calc.mjs 的加法错误",
      model,
      authorization: { allowedCommands: ["node"] },
    });
    assert.equal(result.task.status, "completed");

    const { writeFile } = await import("node:fs/promises");
    const path = await import("node:path");
    await writeFile(path.join(dir, "calc.mjs"), "// 用户手工改写\n", "utf8");

    const report = await result.undoDetailed();
    assert.deepEqual(report.restored, []);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].path, "calc.mjs");
    assert.equal(await read(dir, "calc.mjs"), "// 用户手工改写\n");
    assert.equal(result.lastUndo?.conflicts.length, 1);
  } finally {
    await cleanup(dir);
  }
});

test("priorMessages 会按顺序传给模型，超出预算占比时优先裁剪最旧轮次", async () => {
  const dir = await makeProject(projectFiles());
  try {
    const received = [];
    const inner = new ScriptedModelAdapter([{ text: "继续完成。" }]);
    const model = {
      id: inner.id,
      stream(request) {
        received.push(request.messages);
        return inner.stream(request);
      },
    };
    const result = await runTaskNow({
      projectDir: dir,
      prompt: "第三轮追问",
      priorMessages: [
        { role: "user", content: `第一轮很长：${"甲".repeat(3000)}` },
        { role: "assistant", content: `第一轮回复：${"乙".repeat(3000)}` },
        { role: "user", content: "第二轮问题" },
        { role: "assistant", content: "第二轮回复" },
      ],
      limits: { maxContextBytes: 12_000 },
      model,
    });
    assert.equal(result.task.status, "completed");
    assert.equal(received.length, 1);
    const nonSystem = received[0].filter((message) => message.role !== "system");
    assert.deepEqual(nonSystem, [
      { role: "user", content: "第二轮问题" },
      { role: "assistant", content: "第二轮回复" },
      { role: "user", content: "第三轮追问" },
    ]);
  } finally {
    await cleanup(dir);
  }
});

test("存在 AGENTS.md 时自动注入系统提示，显式传 systemPrompt 时不覆盖", async () => {
  const dir = await makeProject({
    ...projectFiles(),
    "AGENTS.md": "# 协作规范\n默认运行 npm run check:no-ui 验证。\n",
  });
  try {
    const seen = [];
    const makeModel = () => {
      const inner = new ScriptedModelAdapter([{ text: "收到。" }]);
      return {
        id: inner.id,
        stream(request) {
          seen.push(request.messages[0].content);
          return inner.stream(request);
        },
      };
    };

    const first = await runTaskNow({ projectDir: dir, prompt: "检查规范", model: makeModel() });
    assert.equal(first.task.status, "completed");
    assert.match(seen[0], /项目协作约定（来自 AGENTS\.md/);
    assert.match(seen[0], /npm run check:no-ui/);

    const second = await runTaskNow({
      projectDir: dir,
      prompt: "自定义提示",
      systemPrompt: "只用自定义提示",
      model: makeModel(),
    });
    assert.equal(second.task.status, "completed");
    assert.equal(seen[1], "只用自定义提示");
  } finally {
    await cleanup(dir);
  }
});

test("run_command 喂给模型的消息省略重复 summary，且连续失败时附带防死循环提示", async () => {
  const dir = await makeProject({
    ...projectFiles(),
    "fail.mjs": "console.error('boom-error');\nprocess.exit(1);\n",
  });
  try {
    const receivedToolMessages = [];
    const inner = new ScriptedModelAdapter([
      { toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["fail.mjs"] } }] },
      { toolCalls: [{ name: "run_command", arguments: { command: "node", args: ["fail.mjs"] } }] },
      { text: "已停止重试并总结原因。" },
    ]);
    const model = {
      id: inner.id,
      stream(request) {
        const lastTool = [...request.messages].reverse().find((m) => m.role === "tool");
        if (lastTool) receivedToolMessages.push(JSON.parse(lastTool.content));
        return inner.stream(request);
      },
    };
    const result = await runTaskNow({
      projectDir: dir,
      prompt: "测试失败命令处理",
      model,
      authorization: { allowedCommands: ["node"] },
    });
    assert.equal(result.task.status, "completed");
    assert.equal(receivedToolMessages.length, 2);
    assert.equal(Object.hasOwn(receivedToolMessages[0].result, "summary"), false);
    assert.equal(receivedToolMessages[0].result.hint, undefined);
    assert.match(receivedToolMessages[1].result.hint, /已失败 2 次/);
    // 发给界面的 tool_result 事件仍然保留完整 summary
    const toolEvents = result.events.filter((event) => event.type === "tool_result");
    assert.equal(typeof toolEvents[0].data.output.summary, "string");
  } finally {
    await cleanup(dir);
  }
});
