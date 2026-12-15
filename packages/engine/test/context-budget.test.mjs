import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ScriptedModelAdapter, runTaskNow } from "../dist/index.js";
import { cleanup, makeProject, read } from "./helpers.mjs";

function capture(turns, beforeRequest) {
  const script = new ScriptedModelAdapter(turns, { chunkSize: 512 });
  const requests = [];
  const model = {
    id: script.id,
    stream(request) {
      requests.push({ messages: request.messages, tools: request.tools });
      beforeRequest?.(request, requests.length);
      return script.stream(request);
    },
  };
  return { model, requests };
}

function bytes(request) {
  return Buffer.byteLength(JSON.stringify(request));
}

function toolGroups(messages) {
  const groups = [];
  for (let index = 0; index < messages.length; index += 1) {
    const assistant = messages[index];
    assert.notEqual(assistant.role, "tool", "工具结果必须属于一轮 assistant 调用");
    if (!assistant.toolCalls) continue;
    const results = messages.slice(index + 1, index + 1 + assistant.toolCalls.length);
    assert.deepEqual(
      results.map((result) => [result.role, result.toolCallId, result.name]),
      assistant.toolCalls.map((call) => ["tool", call.id, call.name]),
    );
    groups.push([assistant, ...results]);
    index += results.length;
  }
  return groups;
}

const call = (name, args) => ({ name, arguments: args });
const summaryIn = (request) => request.messages.find((message) => message.content?.startsWith("引擎历史摘要"));

test("长任务限住请求字节，保留原始前缀、工具调用组、可核对的摘要及可分页归档", async (t) => {
  const projectDir = await makeProject({
    "big.txt": Array.from({ length: 80 }, (_, i) => `source-line-${i + 1} ${"上下文".repeat(22)}\n`).join(""),
    "target.txt": "needs-confirmation\n",
    "check.mjs": 'console.log("x".repeat(8000)); console.error("check-failure-marker"); process.exit(7);',
  });
  const artifactsDir = await makeProject({});
  t.after(() => Promise.all([cleanup(projectDir), cleanup(artifactsDir)]));
  const compactArtifacts = path.join(artifactsDir, "compact");
  const cap = 25_000;
  const earlierDecision = "先保留现有检查配置，接下来核对 needs-confirmation 对应的分支。";
  function turns() {
    return [
      {
        text: earlierDecision,
        toolCalls: [
          call("create_file", { path: "done.txt", content: "first write\n", overwrite: true }),
          call("run_command", { command: "node", args: ["check.mjs"] }),
          call("search", { path: "target.txt", pattern: "needs-confirmation" }),
        ],
      },
      ...Array.from({ length: 26 }, (_, index) => ({
        text: `现查第 ${index + 1} 段。`,
        toolCalls: [call("read_lines", { path: "big.txt", startLine: index + 1, endLine: index + 20 })],
      })),
      { text: "结束观察。", toolCalls: [call("read_lines", { path: "target.txt", startLine: 1, endLine: 2 })] },
      { text: "收尾。" },
    ];
  }

  const prompt = "完成记录，保留检查结果并继续定位";
  const systemPrompt = "固定系统提示";
  const options = {
    prompt, systemPrompt, projectDir, maxSteps: 40, authorization: { allowedCommands: ["node"] },
  };
  const baseline = capture(turns());
  const baseResult = await runTaskNow({
    ...options,
    model: baseline.model,
    artifactsDir: path.join(artifactsDir, "baseline"),
    limits: { maxContextBytes: 1_000_000, maxTaskTokens: 10_000_000 },
  });
  assert.equal(baseResult.task.status, "completed");
  await fs.unlink(path.join(projectDir, "done.txt"));

  const compactTurns = turns();
  let archiveAlias;
  const compact = capture(compactTurns, (request, requestNumber) => {
    if (requestNumber === compactTurns.length - 1) {
      const summary = summaryIn(request).content;
      archiveAlias = summary.match(/(@context-history-[^/]+)\/<轮次>/)[1] + "/1";
      compactTurns.at(-2).toolCalls[0].arguments.path = archiveAlias;
    }
  });
  const compactResult = await runTaskNow({
    ...options,
    model: compact.model,
    artifactsDir: compactArtifacts,
    limits: { maxContextBytes: cap, maxTaskTokens: 10_000_000 },
  });
  assert.equal(compactResult.task.status, "completed");
  assert.equal(compact.requests.length, baseline.requests.length);

  const fullGroups = [];
  for (const [index, request] of compact.requests.entries()) {
    assert.ok(bytes(request) <= cap);
    assert.deepEqual(request.messages.slice(0, 2), [{ role: "system", content: systemPrompt }, { role: "user", content: prompt }]);
    assert.deepEqual(request.tools, baseline.requests[0].tools);
    const groups = toolGroups(request.messages);
    if (index > 0) fullGroups.push(groups.at(-1));
    if (!summaryIn(request)) assert.deepEqual(groups, fullGroups);
    assert.deepEqual(groups.slice(-2), fullGroups.slice(-2));
    assert.equal(groups.length >= Math.min(index, 2), true);
  }

  const firstCompacted = compact.requests.findIndex(summaryIn);
  assert.ok(firstCompacted > 1);
  assert.ok(bytes(baseline.requests[firstCompacted]) > cap);
  const final = compact.requests.at(-1);
  const summary = summaryIn(final).content;
  assert.match(summary, /done\.txt.*applied/);
  assert.match(summary, /node.*check\.mjs.*exitCode=7/);
  assert.match(summary, /check-failure-marker/);
  assert.match(summary, /target\.txt.*:1:1/);
  assert.match(summary, /先前助手记录（未核验）[\s\S]*先保留现有检查配置/);
  assert.ok(!toolGroups(final.messages).flat().some((message) => message.toolCallId === "call_1_1"));
  const archivePage = JSON.parse(final.messages.at(-1).content).result;
  assert.equal(archivePage.path, archiveAlias);
  assert.equal(archivePage.endLine, 2);
  assert.match(archivePage.content, /"step":1/);
  const archiveDir = path.join(compactArtifacts, archiveAlias.slice(1).split("/")[0]);
  const archived = JSON.parse((await fs.readFile(path.join(archiveDir, "turn-1.txt"), "utf8")).replaceAll("\n", ""));
  assert.deepEqual(archived.messages, fullGroups[0]);

  // 比较相同工作负载，最后一轮追加的归档分页不计入对比。
  const baseBytes = baseline.requests.slice(0, -1).map(bytes);
  const compactBytes = compact.requests.slice(0, -1).map(bytes);
  const total = (counts) => counts.reduce((sum, value) => sum + value, 0);
  assert.ok(total(compactBytes) < total(baseBytes) * 0.6);
  t.diagnostic(`相同 ${baseBytes.length} 次请求，峰值 ${Math.max(...baseBytes)} → ${Math.max(...compactBytes)} B；累计 ${total(baseBytes)} → ${total(compactBytes)} B`);
});

test("累计实际用量达到预算后停止新调用，保留已落地文件和 diff", async (t) => {
  const projectDir = await makeProject({});
  const artifactsDir = await makeProject({});
  t.after(() => Promise.all([cleanup(projectDir), cleanup(artifactsDir)]));
  const { model, requests } = capture([
    { toolCalls: [call("create_file", { path: "landed.txt", content: "kept\n" })], usage: { inputTokens: 90, outputTokens: 10 } },
    { toolCalls: [call("create_file", { path: "pending.txt", content: "not executed" })], usage: { inputTokens: 80, outputTokens: 20 } },
    { text: "预算用尽后不请求。" },
  ]);
  const result = await runTaskNow({
    model, projectDir, artifactsDir, prompt: "完成两份文件",
    limits: { maxTaskTokens: 200 },
    checks: [{ name: "final", command: "node", args: ["pending.txt"] }],
  });
  assert.equal(requests.length, 2);
  assert.equal(result.task.status, "failed");
  assert.deepEqual(result.usage, { inputTokens: 170, outputTokens: 30 });
  assert.deepEqual(result.budgetUsage, result.usage);
  assert.match(result.events.at(-1).data.error, /达到累计 token 预算.*任务未完成/);
  assert.match(result.text, /landed\.txt.*applied/);
  assert.equal(await read(projectDir, "landed.txt"), "kept\n");
  await assert.rejects(fs.access(path.join(projectDir, "pending.txt")), { code: "ENOENT" });
  assert.deepEqual(result.checks, []);
  assert.match(result.diff[0].diff, /\+kept/);
});

test("用量缺失逐项估算，异常大计数饱和，使用量计数不溢出", async (t) => {
  const projectDir = await makeProject({});
  t.after(() => cleanup(projectDir));
  const pending = [call("list_dir", {})];
  const fallback = capture([{ toolCalls: pending, usage: { outputTokens: 2 } }]);
  const result = await runTaskNow({
    model: fallback.model, projectDir, prompt: "用量缺失", limits: { maxTaskTokens: 100 },
  });
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 2 });
  assert.ok(result.budgetUsage.inputTokens > bytes(fallback.requests[0]));
  assert.equal(result.budgetUsage.outputTokens, 2);
  assert.match(result.events.at(-1).data.error, /累计 token 预算/);

  const large = capture([{ toolCalls: pending, usage: { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE } }]);
  const saturated = await runTaskNow({ model: large.model, projectDir, prompt: "异常大用量" });
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(saturated.usage, { inputTokens: max, outputTokens: max });
  assert.match(saturated.events.at(-1).data.error, /累计 token 预算/);
});

test("在固定前缀或受保护的近期轮次超出上限时，不再请求模型", async (t) => {
  const projectDir = await makeProject({});
  const artifactsDir = await makeProject({});
  t.after(() => Promise.all([cleanup(projectDir), cleanup(artifactsDir)]));
  const script = capture([
    { text: "大量文本".repeat(4000), toolCalls: [call("create_file", { path: "kept.txt", content: "已写\n" })] },
    { text: "不能丢弃近期轮次后继续。" },
  ]);
  const opts = { model: script.model, projectDir, artifactsDir, prompt: "保留写入记录" };
  const prefixTooLarge = await runTaskNow({ ...opts, limits: { maxContextBytes: 10 } });
  assert.equal(script.requests.length, 0);
  assert.match(prefixTooLarge.events.at(-1).data.error, /上下文预算/);

  const recentTooLarge = await runTaskNow({ ...opts, limits: { maxContextBytes: 10_000 } });
  assert.equal(script.requests.length, 1);
  assert.match(recentTooLarge.events.at(-1).data.error, /上下文预算.*任务未完成/);
  assert.equal(await read(projectDir, "kept.txt"), "已写\n");
  assert.match(recentTooLarge.diff[0].diff, /\+已写/);
});

test("模型在上报用量后断流，已取得的计数仍保留", async (t) => {
  const projectDir = await makeProject({});
  t.after(() => cleanup(projectDir));
  const model = {
    id: "interrupted-script",
    async *stream() {
      yield { type: "usage", inputTokens: 12 };
      yield { type: "text_delta", text: "部分输出" };
      throw new Error("脚本断流");
    },
  };
  const result = await runTaskNow({ model, projectDir, prompt: "确认断流时的计数" });
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 0 });
  assert.equal(result.budgetUsage.inputTokens, 12);
  assert.ok(result.budgetUsage.outputTokens > 0);
  assert.match(result.events.at(-1).data.error, /脚本断流/);
});

test("maxTaskTokens 设为 null 时取消累计 token 熔断，且高低水位批量压缩保持轮间前缀稳定", async (t) => {
  const projectDir = await makeProject({
    "a.txt": Array.from({ length: 40 }, (_, i) => `row-${i + 1}-${"数据".repeat(20)}\n`).join(""),
  });
  const artifactsDir = await makeProject({});
  t.after(() => Promise.all([cleanup(projectDir), cleanup(artifactsDir)]));

  const turns = [
    ...Array.from({ length: 12 }, (_, index) => ({
      text: `第 ${index + 1} 轮检查。`,
      toolCalls: [call("read_lines", { path: "a.txt", startLine: 1, endLine: 25 })],
      usage: { inputTokens: 200_000, outputTokens: 5_000 },
    })),
    { text: "全部完成。", usage: { inputTokens: 200_000, outputTokens: 1_000 } },
  ];
  const { model, requests } = capture(turns);
  const result = await runTaskNow({
    model,
    projectDir,
    artifactsDir,
    prompt: "持续完成检查",
    systemPrompt: "固定系统提示",
    limits: { maxContextBytes: 22_000, maxTaskTokens: null, recentToolTurns: 2 },
  });

  assert.equal(result.task.status, "completed");
  assert.ok(result.usage.inputTokens > 2_000_000);
  // 统计摘要实际发生变化的次数：批量压到低水位后，多轮之间摘要保持稳定以利于 Prompt Cache 命中。
  const summaries = requests.map((req) => summaryIn(req)?.content ?? null);
  let summaryChanges = 0;
  for (let i = 1; i < summaries.length; i += 1) {
    if (summaries[i] !== summaries[i - 1]) summaryChanges += 1;
  }
  assert.ok(summaryChanges > 0, "长任务应触发批量压缩");
  assert.ok(summaryChanges < 6, `批量压缩应显著少于逐轮改写，实际变化 ${summaryChanges} 次`);
});
