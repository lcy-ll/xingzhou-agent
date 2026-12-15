import { EngineError, OpenAICompatibleModelAdapter, type ModelAdapter, type OpenAICompatibleOptions } from '@xingzhou/engine';
import { createAssistantTextFilter } from '../shared/assistant-text';

export function createTaskModel(options: OpenAICompatibleOptions & { apiKey: string }): ModelAdapter {
  const model = new OpenAICompatibleModelAdapter(options);
  const key = options.apiKey;
  const encodedKey = encodeURIComponent(key);
  const redact = (text: string) => {
    let clean = text.replaceAll(key, '已隐藏');
    if (encodedKey !== key) clean = clean.replaceAll(encodedKey, '已隐藏');
    return clean;
  };
  const safeProviderDetail = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const sanitized = redact(value)
      .replace(/Bearer\s+\S+/gi, 'Bearer 已隐藏')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!sanitized || sanitized.includes(key)) return undefined;
    return sanitized.length <= 240 ? sanitized : `${sanitized.slice(0, 240)}…`;
  };

  function redactArguments(raw: string) {
    try {
      return JSON.stringify(JSON.parse(raw), (_name, value: unknown) => {
        if (typeof value === 'string') return redact(value);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return Object.fromEntries(Object.entries(value).map(([name, item]) => [redact(name), item]));
        }
        return value;
      });
    } catch {
      return redact(raw);
    }
  }

  return {
    id: model.id,
    async *stream(request) {
      let pending = '';
      const assistantText = createAssistantTextFilter();
      const args = new Map<number, string>();
      try {
        for await (const event of model.stream(request)) {
          if (event.type === 'text_delta') {
            const content = assistantText.push(event.text);
            if (!content) continue;
            // Retain a suffix only while it can be the start of a credential split across SSE chunks.
            const text = redact(pending + content);
            let suffix = Math.min(text.length, key.length - 1);
            while (suffix > 0 && !text.endsWith(key.slice(0, suffix))) suffix--;
            const visible = text.slice(0, text.length - suffix);
            pending = text.slice(visible.length);
            if (visible) yield { type: 'text_delta', text: visible };
          } else if (event.type === 'tool_call_arguments_delta') {
            args.set(event.index, (args.get(event.index) ?? '') + event.delta);
          } else if (event.type === 'tool_call_start') {
            yield { ...event, id: redact(event.id), name: redact(event.name) };
          } else if (event.type === 'finish') {
            const cleaned = redact(pending + assistantText.finish());
            if (cleaned) yield { type: 'text_delta', text: cleaned };
            for (const [index, raw] of args) {
              yield { type: 'tool_call_arguments_delta', index, delta: redactArguments(raw) };
            }
            yield { ...event, error: event.error && redact(event.error) };
          } else {
            yield event;
          }
        }
      } catch (error) {
        // Provider error bodies may reflect authorization headers, including escaped copies.
        if (error instanceof EngineError && typeof error.details.status === 'number') {
          const detail = safeProviderDetail(error.details.providerMessage);
          throw new EngineError(
            'model_error',
            `模型接口返回 HTTP ${error.details.status}${detail ? `（${detail}）` : ''}。请检查「设置 → 模型连接」中的地址、模型名称和 API Key。`,
          );
        }
        if (error instanceof EngineError && (error.code === 'timeout' || error.code === 'cancelled')) throw error;
        throw new EngineError('model_error', '模型请求失败。请检查「设置 → 模型连接」中的地址以及网络连接。');
      }
    },
  };
}
