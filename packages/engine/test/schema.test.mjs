import test from "node:test";
import assert from "node:assert/strict";
import { parseAndValidate, validateValue } from "../dist/index.js";

const schema = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1 },
    startLine: { type: "integer", minimum: 1 },
    mode: { type: "string", enum: ["fast", "safe"] },
    flag: { type: "boolean" },
    items: { type: "array", items: { type: "string" }, maxItems: 2 },
  },
  required: ["path"],
  additionalProperties: false,
};

test("缺少必填参数时报告错误", () => {
  const result = validateValue(schema, { startLine: 1 });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("；"), /path 为必填参数/);
});

test("多余参数在 additionalProperties:false 下被拒绝", () => {
  const result = validateValue(schema, { path: "a.txt", extra: 1 });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("；"), /extra 不是受支持的参数/);
});

test("整数边界与类型都会被校验", () => {
  const zero = validateValue(schema, { path: "a.txt", startLine: 0 });
  assert.equal(zero.ok, false);
  assert.match(zero.errors.join("；"), /不能小于 1/);

  const float = validateValue(schema, { path: "a.txt", startLine: 1.5 });
  assert.equal(float.ok, false);
  assert.match(float.errors.join("；"), /应为整数/);
});

test("枚举、数组长度与布尔类型", () => {
  assert.equal(validateValue(schema, { path: "a.txt", mode: "slow" }).ok, false);
  assert.equal(validateValue(schema, { path: "a.txt", items: ["a", "b", "c"] }).ok, false);
  assert.equal(validateValue(schema, { path: "a.txt", flag: "yes" }).ok, false);
  assert.equal(validateValue(schema, { path: "a.txt", mode: "fast", flag: true }).ok, true);
});

test("parseAndValidate 先解析 JSON 再校验", () => {
  const bad = parseAndValidate(schema, '{"path":');
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join("；"), /不是合法 JSON/);

  const good = parseAndValidate(schema, '{"path":"src/a.ts","startLine":3}');
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, { path: "src/a.ts", startLine: 3 });
});

test("空参数串按空对象处理", () => {
  const result = parseAndValidate(schema, "  ");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("；"), /path 为必填参数/);
});
