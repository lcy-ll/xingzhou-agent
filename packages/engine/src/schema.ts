/**
 * 最小 JSON Schema 子集 + 校验器。
 * 之所以自带实现：M1 不引入第三方依赖，同时保证"参数校验通过后才执行工具"的语义可测试。
 */
export interface SchemaBase {
  description?: string;
}

export type JsonSchema =
  | (SchemaBase & {
      type: "object";
      properties: Record<string, JsonSchema>;
      required?: string[];
      additionalProperties?: boolean;
    })
  | (SchemaBase & {
      type: "array";
      items: JsonSchema;
      minItems?: number;
      maxItems?: number;
    })
  | (SchemaBase & {
      type: "string";
      enum?: string[];
      pattern?: string;
      minLength?: number;
      maxLength?: number;
    })
  | (SchemaBase & {
      type: "integer";
      minimum?: number;
      maximum?: number;
    })
  | (SchemaBase & {
      type: "number";
      minimum?: number;
      maximum?: number;
    })
  | (SchemaBase & { type: "boolean" })
  | (SchemaBase & { type: "null" });

export type ValidationResult =
  | { ok: true; value: unknown }
  | { ok: false; errors: string[] };

function describeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateInto(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  switch (schema.type) {
    case "object": {
      if (describeType(value) !== "object") {
        errors.push(`${path} 应为对象，实际为 ${describeType(value)}`);
        return;
      }
      const record = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(schema.properties)) {
        if (key in record) {
          validateInto(child, record[key], `${path}.${key}`, errors);
        }
      }
      for (const key of schema.required ?? []) {
        if (!(key in record)) errors.push(`${path}.${key} 为必填参数`);
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(record)) {
          if (!(key in schema.properties)) errors.push(`${path}.${key} 不是受支持的参数`);
        }
      }
      return;
    }
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path} 应为数组，实际为 ${describeType(value)}`);
        return;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push(`${path} 至少需要 ${schema.minItems} 个元素`);
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push(`${path} 最多允许 ${schema.maxItems} 个元素`);
      }
      value.forEach((item, index) => validateInto(schema.items, item, `${path}[${index}]`, errors));
      return;
    }
    case "string": {
      if (typeof value !== "string") {
        errors.push(`${path} 应为字符串，实际为 ${describeType(value)}`);
        return;
      }
      if (schema.enum && !schema.enum.includes(value)) {
        errors.push(`${path} 取值必须是 ${schema.enum.join(" / ")} 之一`);
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        errors.push(`${path} 长度不能小于 ${schema.minLength}`);
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push(`${path} 长度不能大于 ${schema.maxLength}`);
      }
      if (schema.pattern) {
        let pattern: RegExp;
        try {
          pattern = new RegExp(schema.pattern);
        } catch {
          errors.push(`${path} 的 schema pattern 非法`);
          return;
        }
        if (!pattern.test(value)) errors.push(`${path} 不匹配 ${schema.pattern}`);
      }
      return;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${path} 应为整数，实际为 ${describeType(value)}`);
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        errors.push(`${path} 不能小于 ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        errors.push(`${path} 不能大于 ${schema.maximum}`);
      }
      return;
    }
    case "number": {
      if (typeof value !== "number" || Number.isNaN(value)) {
        errors.push(`${path} 应为数字，实际为 ${describeType(value)}`);
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        errors.push(`${path} 不能小于 ${schema.minimum}`);
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        errors.push(`${path} 不能大于 ${schema.maximum}`);
      }
      return;
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        errors.push(`${path} 应为布尔值，实际为 ${describeType(value)}`);
      }
      return;
    }
    case "null": {
      if (value !== null) errors.push(`${path} 应为 null，实际为 ${describeType(value)}`);
      return;
    }
    default: {
      errors.push(`${path} 使用了不支持的 schema 类型`);
    }
  }
}

export function validateValue(schema: JsonSchema, value: unknown, root = "参数"): ValidationResult {
  const errors: string[] = [];
  validateInto(schema, value, root, errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** 校验模型给出的 JSON 参数文本：先 JSON.parse，再按 schema 校验。 */
export function parseAndValidate(
  schema: JsonSchema,
  rawArguments: string,
): { ok: true; value: unknown } | { ok: false; errors: string[] } {
  const trimmed = rawArguments.trim();
  let parsed: unknown;
  try {
    parsed = trimmed.length === 0 ? {} : JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, errors: [`参数不是合法 JSON：${(error as Error).message}`] };
  }
  return validateValue(schema, parsed);
}
