/** 设置 › 工作流：功能开关、并行步骤上限、默认步骤智能体、Auto 候选池与自定义模型档位。 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { engineCall } from '../bridge';
import type { ModelInfo } from '../types';

interface WorkflowPrefs {
  enabled: boolean;
  suggestInChat: boolean;
  maxWorkingSteps: number;
  defaultStepMode: string;
  defaultStepModel: string;
  autoPool: string[];
  customModels: { model: string; tier: string }[];
}

const DEFAULT_PREFS: WorkflowPrefs = {
  enabled: true,
  suggestInChat: true,
  maxWorkingSteps: 6,
  defaultStepMode: 'session',
  defaultStepModel: '',
  autoPool: [],
  customModels: [],
};

interface WorkflowSettingsPanelProps {
  /** 未保存改动状态变化通知（供设置弹窗在关闭前保存）。 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 设置弹窗持有，注册「保存当前草稿」的方法，点击「完成」或关闭前调用。 */
  saveRef?: MutableRefObject<(() => Promise<boolean>) | null>;
}

export function WorkflowSettingsPanel({ onDirtyChange, saveRef }: WorkflowSettingsPanelProps = {}) {
  const [prefs, setPrefs] = useState<WorkflowPrefs>(DEFAULT_PREFS);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [newTierModel, setNewTierModel] = useState('');
  const [newTier, setNewTier] = useState('balanced');
  const prefsRef = useRef<WorkflowPrefs>(DEFAULT_PREFS);
  const savedSnapshotRef = useRef('');

  useEffect(() => {
    let alive = true;
    void Promise.allSettled([
      engineCall<WorkflowPrefs>('workflow.settings.get'),
      engineCall<ModelInfo[]>('model.list'),
    ]).then(([prefRes, modelRes]) => {
      if (!alive) return;
      const merged =
        prefRes.status === 'fulfilled' && prefRes.value ? { ...DEFAULT_PREFS, ...prefRes.value } : DEFAULT_PREFS;
      savedSnapshotRef.current = JSON.stringify(merged);
      prefsRef.current = merged;
      setPrefs(merged);
      if (modelRes.status === 'fulfilled' && Array.isArray(modelRes.value)) {
        setModels(modelRes.value);
      }
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 保持草稿 ref 与 state 同步，供关闭设置前保存最新值；并通知弹窗是否存在未保存改动。
  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);

  useEffect(() => {
    if (loading) return;
    onDirtyChange?.(JSON.stringify(prefs) !== savedSnapshotRef.current);
  }, [prefs, loading, onDirtyChange]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const persistPrefs = useCallback(async (next: WorkflowPrefs): Promise<boolean> => {
    setSaving(true);
    try {
      const saved = await engineCall<WorkflowPrefs>('workflow.settings.save', { ...next });
      const merged = { ...DEFAULT_PREFS, ...(saved || next) };
      savedSnapshotRef.current = JSON.stringify(merged);
      prefsRef.current = merged;
      setPrefs(merged);
      setStatus({ kind: 'ok', text: '工作流设置已保存' });
      return true;
    } catch (err) {
      setStatus({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  useEffect(() => {
    if (!saveRef) return;
    saveRef.current = async () => {
      if (loading) return true;
      if (JSON.stringify(prefsRef.current) === savedSnapshotRef.current) return true;
      return persistPrefs(prefsRef.current);
    };
    return () => {
      saveRef.current = null;
    };
  }, [saveRef, loading, persistPrefs]);

  const nativeModels = models.filter((m) => !m.cliEngineId && !m.geminiDock);

  const togglePool = (id: string) => {
    setPrefs((prev) => ({
      ...prev,
      autoPool: prev.autoPool.includes(id) ? prev.autoPool.filter((x) => x !== id) : [...prev.autoPool, id],
    }));
  };

  const handleSave = async () => {
    setStatus(null);
    await persistPrefs(prefsRef.current);
  };

  if (loading) {
    return <div className="settings-pane">正在读取工作流设置…</div>;
  }

  return (
    <div className="settings-pane wf-settings-panel">
      <div className="settings-card">
        <div className="wb-section-head">
          <h3 className="wb-section-title">工作流</h3>
        </div>
        <div className="wf-settings-row">
          <div>
            <strong>启用工作流功能</strong>
            <small>关闭后工作流入口与启动都会被拒绝</small>
          </div>
          <input
            type="checkbox"
            aria-label="启用工作流功能"
            checked={prefs.enabled}
            onChange={(e) => setPrefs({ ...prefs, enabled: e.target.checked })}
          />
        </div>
        <div className="wf-settings-row">
          <div>
            <strong>智能体建议工作流</strong>
            <small>普通会话里智能体觉得需要工作流时可以提出建议</small>
          </div>
          <input
            type="checkbox"
            aria-label="智能体建议工作流"
            checked={prefs.suggestInChat}
            onChange={(e) => setPrefs({ ...prefs, suggestInChat: e.target.checked })}
          />
        </div>
        <div className="wf-settings-row">
          <div>
            <strong>同时进行的步骤</strong>
            <small>所有工作流任务加起来同时执行的步骤上限，其余步骤排队等待</small>
          </div>
          <input
            type="number"
            min={1}
            max={32}
            className="wb-input wf-settings-number"
            aria-label="同时进行的步骤上限"
            value={prefs.maxWorkingSteps}
            onChange={(e) => setPrefs({ ...prefs, maxWorkingSteps: Number(e.target.value) || 1 })}
          />
        </div>
      </div>

      <div className="settings-card">
        <h3 className="wb-section-title">默认步骤智能体</h3>
        <small className="wb-footnote">用于没有单独固定模型或角色的工作流步骤。</small>
        <div className="wf-settings-row">
          <div>
            <strong>步骤默认智能体</strong>
            <small>跟随发起会话时使用发起任务所选的模型</small>
          </div>
          <select
            className="wb-select wf-settings-select"
            aria-label="步骤默认智能体"
            value={prefs.defaultStepMode}
            onChange={(e) => setPrefs({ ...prefs, defaultStepMode: e.target.value })}
          >
            <option value="session">跟随发起会话</option>
            <option value="pinned">固定模型</option>
          </select>
        </div>
        {prefs.defaultStepMode === 'pinned' && (
          <div className="wf-settings-row">
            <div>
              <strong>固定使用的模型</strong>
              <small>未单独指定模型的步骤统一使用该模型</small>
            </div>
            <select
              className="wb-select wf-settings-select"
              aria-label="固定步骤模型"
              value={prefs.defaultStepModel}
              onChange={(e) => setPrefs({ ...prefs, defaultStepModel: e.target.value })}
            >
              <option value="">选择模型</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name || m.id}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="settings-card">
        <h3 className="wb-section-title">Auto 候选模型池</h3>
        <small className="wb-footnote">开启 Auto 调度时优先从勾选的模型中挑选；不勾选则从全部内置模型中按提示选择。</small>
        <div className="wf-settings-models">
          {nativeModels.length === 0 ? (
            <small className="wb-footnote">暂无内置模型。</small>
          ) : (
            nativeModels.map((m) => (
              <label key={m.id} className="wf-settings-model-item">
                <input
                  type="checkbox"
                  checked={prefs.autoPool.includes(m.id)}
                  onChange={() => togglePool(m.id)}
                />
                <span>{m.name || m.id}</span>
              </label>
            ))
          )}
        </div>
      </div>

      <div className="settings-card">
        <h3 className="wb-section-title">自定义模型档位</h3>
        <small className="wb-footnote">为中转或自定义模型标注 Fast / Balanced / Strong 档位，供 Auto 结合步骤提示选择。</small>
        {prefs.customModels.length > 0 && (
          <div className="wf-settings-tier-list">
            {prefs.customModels.map((item, idx) => (
              <div key={idx} className="wf-settings-tier-row">
                <input type="text" className="wb-input" value={item.model} readOnly />
                <select className="wb-select" value={item.tier} onChange={(e) => {
                  const next = [...prefs.customModels];
                  next[idx] = { ...next[idx], tier: e.target.value };
                  setPrefs({ ...prefs, customModels: next });
                }}>
                  <option value="fast">Fast</option>
                  <option value="balanced">Balanced</option>
                  <option value="strong">Strong</option>
                </select>
                <button type="button" className="wb-btn-ghost" onClick={() => setPrefs({ ...prefs, customModels: prefs.customModels.filter((_, i) => i !== idx) })}>
                  移除
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="wf-settings-tier-row">
          <input
            type="text"
            className="wb-input"
            placeholder="自定义模型 ID（如 relay/model）"
            value={newTierModel}
            onChange={(e) => setNewTierModel(e.target.value)}
          />
          <select className="wb-select" value={newTier} onChange={(e) => setNewTier(e.target.value)} aria-label="模型档位">
            <option value="fast">Fast</option>
            <option value="balanced">Balanced</option>
            <option value="strong">Strong</option>
          </select>
          <button
            type="button"
            className="wb-btn-ghost"
            disabled={!newTierModel.trim()}
            onClick={() => {
              setPrefs({ ...prefs, customModels: [...prefs.customModels, { model: newTierModel.trim(), tier: newTier }] });
              setNewTierModel('');
            }}
          >
            添加
          </button>
        </div>
      </div>

      {status && (
        <div className={status.kind === 'ok' ? 'wf-note' : 'wb-error'} role="status">
          {status.text}
        </div>
      )}
      <div className="wf-toolbar">
        <button type="button" className="wb-btn-accent" disabled={saving} onClick={() => void handleSave()}>
          {saving ? '保存中…' : '保存工作流设置'}
        </button>
      </div>
    </div>
  );
}
