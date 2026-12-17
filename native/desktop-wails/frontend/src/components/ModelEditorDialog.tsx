/** 提供商模型配置编辑弹窗及 token 上限格式化/默认模型构造工具。 */

import { useState } from 'react';
import { REASONING_TIERS, type ProviderModelConfig } from '../types';
import { IconClose } from './Icons';

const SELECTABLE_REASONING_LEVELS = REASONING_TIERS.filter((tier) => tier.value !== '');

const DEFAULT_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh'];

// 上下文窗口与最大输出的常用档位（单位 token）；需要其它数值时选「自定义…」手动输入
const CONTEXT_WINDOW_PRESETS = [16_000, 32_000, 64_000, 128_000, 200_000, 256_000, 512_000, 1_000_000, 2_000_000];
const MAX_OUTPUT_PRESETS = [0, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 1_000_000];

/** 解析 128K / 200K / 1M / 1000000 等 token 数简写 */
function parseTokenLimit(raw: string): number {
  const s = raw.trim().toUpperCase().replaceAll(',', '');
  if (!s) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
  if (!m) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  const num = parseFloat(m[1]);
  const unit = m[2];
  if (unit === 'M') return Math.round(num * 1_000_000);
  if (unit === 'K') return Math.round(num * 1_000);
  return Math.round(num);
}

/** 将整数 token 上限格式化为 K/M 简写用于表单展示。 */
export function formatTokenLimit(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

/** 按给定模型 ID 构造一份带默认能力参数的模型配置对象。 */
export function createDefaultModel(id: string): ProviderModelConfig {
  return {
    id,
    name: '',
    supportsImage: true,
    supportsReasoning: true,
    reasoningEffort: '',
    reasoningLevels: [...DEFAULT_REASONING_LEVELS],
    contextWindow: 128000,
    maxOutputTokens: 0,
    useResponsesApi: false,
  };
}

/** 模型编辑弹窗属性。 */
interface ModelEditorDialogProps {
  initial: ProviderModelConfig;
  isNew: boolean;
  existingIds: Set<string>;
  onSave: (model: ProviderModelConfig) => void;
  onClose: () => void;
}

/** 独立「编辑模型」弹窗（参考简洁深色卡片布局：能力复选框、默认思考强度、支持的思考强度网格、输入/输出 token 上限） */
export function ModelEditorDialog({ initial, isNew, existingIds, onSave, onClose }: ModelEditorDialogProps) {
  const [id, setId] = useState(initial.id);
  const [name, setName] = useState(initial.name === initial.id ? '' : initial.name);
  const [supportsImage, setSupportsImage] = useState(Boolean(initial.supportsImage));
  const [supportsReasoning, setSupportsReasoning] = useState(
    initial.supportsReasoning !== undefined
      ? initial.supportsReasoning
      : Boolean(initial.reasoningEffort || (initial.reasoningLevels && initial.reasoningLevels.length > 0)),
  );
  const [reasoningEffort, setReasoningEffort] = useState(initial.reasoningEffort || '');
  const [reasoningLevels, setReasoningLevels] = useState<string[]>(
    initial.reasoningLevels && initial.reasoningLevels.length > 0
      ? [...initial.reasoningLevels]
      : [...DEFAULT_REASONING_LEVELS],
  );
  const [contextInput, setContextInput] = useState(formatTokenLimit(initial.contextWindow));
  const [outputInput, setOutputInput] = useState(formatTokenLimit(initial.maxOutputTokens));
  const [contextCustom, setContextCustom] = useState(
    !CONTEXT_WINDOW_PRESETS.includes(parseTokenLimit(formatTokenLimit(initial.contextWindow))),
  );
  const [outputCustom, setOutputCustom] = useState(
    parseTokenLimit(formatTokenLimit(initial.maxOutputTokens)) > 0 &&
      !MAX_OUTPUT_PRESETS.includes(parseTokenLimit(formatTokenLimit(initial.maxOutputTokens))),
  );
  const [useResponsesApi, setUseResponsesApi] = useState(Boolean(initial.useResponsesApi));
  const [error, setError] = useState('');

  const allowCloseReasoning = reasoningLevels.includes('none');

  // 切换某个可选思考强度档位的启用状态
  const toggleLevel = (lv: string) => {
    setReasoningLevels((prev) => (prev.includes(lv) ? prev.filter((x) => x !== lv) : [...prev, lv]));
  };

  // 切换是否允许将思考强度设为 none（关闭思考）
  const toggleAllowClose = (checked: boolean) => {
    setReasoningLevels((prev) => {
      if (checked) return prev.includes('none') ? prev : [...prev, 'none'];
      return prev.filter((x) => x !== 'none');
    });
  };

  // 校验模型 ID 唯一性并将表单字段组装后回传给父组件保存
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = id.trim();
    if (!cleanId) {
      setError('请填写模型 ID（例如 global:deepseek-v4.1-flash）。');
      return;
    }
    if (cleanId !== initial.id && existingIds.has(cleanId)) {
      setError('该模型 ID 已在当前提供商列表中。');
      return;
    }
    const levels = supportsReasoning ? reasoningLevels : [];
    const effort = supportsReasoning ? reasoningEffort : '';
    onSave({
      id: cleanId,
      name: name.trim(),
      supportsImage,
      supportsReasoning,
      reasoningEffort: effort,
      reasoningLevels: levels,
      contextWindow: parseTokenLimit(contextInput),
      maxOutputTokens: parseTokenLimit(outputInput),
      useResponsesApi,
    });
  };

  return (
    <div className="submodal-backdrop" onMouseDown={onClose}>
      <form className="model-editor-modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={handleSubmit}>
        <div className="submodal-head">
          <h3>{isNew ? '添加模型' : '编辑模型'}</h3>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <IconClose />
          </button>
        </div>

        <div className="submodal-body">
          <div className="field-block">
            <label>模型 ID</label>
            <input
              type="text"
              autoFocus
              value={id}
              onChange={(e) => {
                setId(e.target.value);
                setError('');
              }}
              placeholder="例如 global:deepseek-v4.1-flash"
            />
          </div>

          <div className="field-block">
            <label>显示名称（可选）</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="留空则直接显示模型 ID"
            />
          </div>

          <div className="field-block">
            <label>高级配置</label>
            <div className="check-row-wrap">
              <label className="mac-check">
                <input
                  type="checkbox"
                  checked={supportsImage}
                  onChange={(e) => setSupportsImage(e.target.checked)}
                />
                <span>图片输入</span>
              </label>
              <label className="mac-check">
                <input
                  type="checkbox"
                  checked={supportsReasoning}
                  onChange={(e) => setSupportsReasoning(e.target.checked)}
                />
                <span>思考模式</span>
              </label>
              {supportsReasoning && (
                <label className="mac-check">
                  <input
                    type="checkbox"
                    checked={allowCloseReasoning}
                    onChange={(e) => toggleAllowClose(e.target.checked)}
                  />
                  <span>允许关闭思考</span>
                </label>
              )}
              <label
                className="mac-check"
                title="启用后使用 /responses 协议通信，适合 GPT-5 / o3 / Codex 等原生 Responses 模型"
              >
                <input
                  type="checkbox"
                  checked={useResponsesApi}
                  onChange={(e) => setUseResponsesApi(e.target.checked)}
                />
                <span>OpenAI Responses API</span>
              </label>
            </div>
          </div>

          {supportsReasoning && (
            <>
              <div className="field-block">
                <label>默认思考强度</label>
                <select value={reasoningEffort} onChange={(e) => setReasoningEffort(e.target.value)}>
                  {REASONING_TIERS.map((t) => (
                    <option key={t.value || 'default'} value={t.value}>
                      {t.label}
                      {t.note ? `（${t.note}）` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field-block">
                <label>支持的思考强度</label>
                <div className="level-check-grid">
                  {SELECTABLE_REASONING_LEVELS.map((lv) => (
                    <label key={lv.value} className="mac-check">
                      <input
                        type="checkbox"
                        checked={reasoningLevels.includes(lv.value)}
                        onChange={() => toggleLevel(lv.value)}
                      />
                      <span>{lv.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="field-two-col">
            <div className="field-block">
              <label>输入（上下文窗口）</label>
              <select
                aria-label="输入上下文窗口"
                value={contextCustom ? '__custom__' : String(parseTokenLimit(contextInput))}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value === '__custom__') {
                    setContextCustom(true);
                    if (!contextInput) setContextInput('128K');
                    return;
                  }
                  setContextCustom(false);
                  setContextInput(formatTokenLimit(Number(value)));
                }}
              >
                {CONTEXT_WINDOW_PRESETS.map((value) => (
                  <option key={value} value={String(value)}>{formatTokenLimit(value)}</option>
                ))}
                <option value="__custom__">自定义…</option>
              </select>
              {contextCustom && (
                <input
                  type="text"
                  value={contextInput}
                  onChange={(e) => setContextInput(e.target.value)}
                  placeholder="例如 128K、200K、1M"
                />
              )}
            </div>
            <div className="field-block">
              <label>输出（最大输出）</label>
              <select
                aria-label="最大输出"
                value={outputCustom ? '__custom__' : String(parseTokenLimit(outputInput))}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value === '__custom__') {
                    setOutputCustom(true);
                    if (!outputInput) setOutputInput('16K');
                    return;
                  }
                  setOutputCustom(false);
                  setOutputInput(Number(value) ? formatTokenLimit(Number(value)) : '');
                }}
              >
                {MAX_OUTPUT_PRESETS.map((value) => (
                  <option key={value} value={String(value)}>
                    {value === 0 ? '未设置（跟随模型）' : formatTokenLimit(value)}
                  </option>
                ))}
                <option value="__custom__">自定义…</option>
              </select>
              {outputCustom && (
                <input
                  type="text"
                  value={outputInput}
                  onChange={(e) => setOutputInput(e.target.value)}
                  placeholder="例如 16K、64K、128K"
                />
              )}
            </div>
          </div>

          {error && <div className="submodal-error">{error}</div>}
        </div>

        <div className="submodal-foot">
          <button type="button" className="btn-outline" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-light-primary">
            保存
          </button>
        </div>
      </form>
    </div>
  );
}
