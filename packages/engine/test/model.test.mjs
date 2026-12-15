import test from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import { OpenAICompatibleModelAdapter } from "../dist/index.js";

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function addressOf(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}/v1`;
}

async function collect(adapter) {
  const events = [];
  for await (const event of adapter.stream({ messages: [{ role: "user", content: "hi" }], tools: [] })) {
    events.push(event);
  }
  return events;
}

test("OpenAI 兼容适配器解析 SSE 文本、工具调用增量与用量", async () => {
  let received = null;
  const server = await startServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received = JSON.parse(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"role":"assistant","content":"he"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"llo"}}]}\n\n');
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_lines","arguments":"{\\"path\\":"}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.txt\\"}"}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":11,"completion_tokens":7}}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  try {
    const adapter = new OpenAICompatibleModelAdapter({
      model: "fake-model",
      baseUrl: addressOf(server),
      apiKey: "test-key",
    });
    const events = await collect(adapter);

    const text = events.filter((event) => event.type === "text_delta").map((event) => event.text).join("");
    assert.equal(text, "hello");

    const start = events.find((event) => event.type === "tool_call_start");
    assert.equal(start.name, "read_lines");
    assert.equal(start.id, "call_1");

    const args = events
      .filter((event) => event.type === "tool_call_arguments_delta")
      .map((event) => event.delta)
      .join("");
    assert.deepEqual(JSON.parse(args), { path: "a.txt" });

    const usage = events.find((event) => event.type === "usage");
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 7);

    const finish = events.at(-1);
    assert.equal(finish.type, "finish");
    assert.equal(finish.reason, "tool_calls");

    assert.equal(received.model, "fake-model");
    assert.equal(received.stream, true);
    assert.equal(received.messages[0].content, "hi");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("HTTP 错误映射为 model_error", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(429, { "content-type": "application/json" });
    res.end('{"error":"rate limited"}');
  });
  try {
    const adapter = new OpenAICompatibleModelAdapter({
      model: "fake-model",
      baseUrl: addressOf(server),
      apiKey: "test-key",
      retryDelayMs: 10,
    });
    await assert.rejects(collect(adapter), (error) => {
      assert.equal(error.code, "model_error");
      assert.match(error.message, /HTTP 429/);
      assert.equal(error.details.providerMessage, "rate limited");
      return true;
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("429/503 瞬时错误自动重试后成功", async () => {
  let attempts = 0;
  const server = await startServer((_req, res) => {
    attempts += 1;
    if (attempts === 1) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      res.end('{"error":{"message":"slow down"}}');
      return;
    }
    if (attempts === 2) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":{"message":"overloaded"}}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });
  try {
    const adapter = new OpenAICompatibleModelAdapter({
      model: "fake-model",
      baseUrl: addressOf(server),
      apiKey: "test-key",
      maxRetries: 2,
      retryDelayMs: 10,
    });
    const events = await collect(adapter);
    assert.equal(attempts, 3);
    const text = events.filter((event) => event.type === "text_delta").map((event) => event.text).join("");
    assert.equal(text, "recovered");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("网关拒绝 stream_options 时自动降级并记住偏好，同时支持 reasoning_content", async () => {
  const bodies = [];
  const server = await startServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(raw);
      bodies.push(parsed);
      if (parsed.stream_options) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"error":{"message":"Unknown parameter: stream_options"}}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  try {
    const adapter = new OpenAICompatibleModelAdapter({
      model: "fake-model",
      baseUrl: addressOf(server),
      apiKey: "test-key",
    });
    const first = [];
    for await (const event of adapter.stream({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, reasoningContent: "prev-thought", toolCalls: [{ id: "c1", name: "list_dir", arguments: "{}" }] },
        { role: "tool", toolCallId: "c1", name: "list_dir", content: "{}" },
      ],
      tools: [],
    })) {
      first.push(event);
    }
    assert.equal(bodies.length, 2);
    assert.ok(bodies[0].stream_options);
    assert.equal(bodies[1].stream_options, undefined);
    assert.equal(bodies[1].messages[1].reasoning_content, "prev-thought");
    assert.equal(
      first.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join(""),
      "think",
    );

    await collect(adapter);
    assert.equal(bodies.length, 3);
    assert.equal(bodies[2].stream_options, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("请求超时映射为 timeout", async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    // 故意不结束响应
    res.write('data: {"choices":[{"delta":{"content":"慢"}}]}\n\n');
  });
  try {
    const adapter = new OpenAICompatibleModelAdapter({
      model: "fake-model",
      baseUrl: addressOf(server),
      apiKey: "test-key",
      timeoutMs: 150,
    });
    await assert.rejects(collect(adapter), (error) => {
      assert.equal(error.code, "timeout");
      return true;
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
