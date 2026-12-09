import type {
  ModelAdapter,
  ModelFinishReason,
  ModelRequest,
  ModelStreamEvent,
} from "./types.js";

export interface ScriptedToolCall {
  name: string;
  /** 传对象会 JSON.stringify；传字符串则原样输出（便于构造非法参数用例） */
  arguments: unknown;
}

export interface ScriptedTurn {
  text?: string;
  toolCalls?: ScriptedToolCall[];
  finishReason?: ModelFinishReason;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface ScriptedAdapterOptions {
  /** 文本与参数增量的切块大小，用来验证引擎对增量工具调用的拼装 */
  chunkSize?: number;
  usage?: { inputTokens?: number; outputTokens?: number };
}

function chunks(text: string, size: number): string[] {
  if (text.length === 0) return [];
  const result: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    result.push(text.slice(index, index + size));
  }
  return result;
}

/**
 * 确定性模型适配器：按脚本逐轮返回文本与工具调用，不依赖网络与密钥。
 * 工具参数同样以增量下发，因此可以覆盖”流式拼装 + 完整后才执行”的路径。
 */
export class ScriptedModelAdapter implements ModelAdapter {
  readonly id = "scripted";
  private cursor = 0;

  constructor(
    private readonly turns: ScriptedTurn[],
    private readonly options: ScriptedAdapterOptions = {},
  ) {}

  get turnCount(): number {
    return this.turns.length;
  }

  get consumedTurns(): number {
    return this.cursor;
  }

  reset(): void {
    this.cursor = 0;
  }

  async *stream(_request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
    const turn = this.turns[this.cursor];
    this.cursor += 1;
    if (!turn) {
      yield { type: "finish", reason: "stop" };
      return;
    }

    const chunkSize = Math.max(1, this.options.chunkSize ?? 16);
    for (const piece of chunks(turn.text ?? "", chunkSize)) {
      yield { type: "text_delta", text: piece };
    }

    const calls = turn.toolCalls ?? [];
    for (const [index, call] of calls.entries()) {
      const id = `call_${this.cursor}_${index + 1}`;
      yield { type: "tool_call_start", index, id, name: call.name };
      const raw = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {});
      for (const piece of chunks(raw, chunkSize)) {
        yield { type: "tool_call_arguments_delta", index, delta: piece };
      }
    }

    const usage = turn.usage ?? this.options.usage;
    if (usage) {
      yield { type: "usage", inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
    }
    yield {
      type: "finish",
      reason: turn.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop"),
    };
  }
}
