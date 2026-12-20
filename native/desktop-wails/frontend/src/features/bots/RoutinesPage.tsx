/** 例行任务页面：支持指定目标 Bot（target_json.kind='bot'）、编辑调度表达式及展示最近/下次触发信息。 */

import { useState } from 'react';
import { BotAvatarBadge } from './BotAvatarBadge';
import type { BotRecord, RoutineRecord } from './types';

interface Props {
  routines: RoutineRecord[];
  bots?: BotRecord[];
  onUpsert: (r: Partial<RoutineRecord> & { name: string }) => Promise<RoutineRecord>;
  onDelete: (id: string) => Promise<void>;
}

function formatTriggerTime(iso?: string): string {
  if (!iso) return '尚未触发';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function RoutinesPage({ routines, bots = [], onUpsert, onDelete }: Props) {
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('0 9 * * 1-5');
  const [targetBotId, setTargetBotId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);

  const botById = new Map(bots.map((b) => [b.id, b]));

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const target = targetBotId ? { kind: 'bot', botId: targetBotId } : {};
    await onUpsert({
      name: trimmed,
      schedule: schedule.trim(),
      target,
      prompt: prompt.trim(),
      enabled: true,
    });
    setName('');
    setTargetBotId('');
    setPrompt('');
    setCreating(false);
  };

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>例行</h1>
            <p>管理定时运行的巡检、日报与自动化提醒任务，可指定由某个 Bot 自动执行。</p>
          </div>
          <button type="button" className="wb-btn-ink" onClick={() => setCreating((v) => !v)}>
            {creating ? '收起' : '＋ 新建例行任务'}
          </button>
        </header>

        {creating && (
          <section className="wb-section">
            <div className="wb-row-2">
              <div className="wb-field">
                <label htmlFor="rt-name">名称</label>
                <input
                  id="rt-name"
                  type="text"
                  className="wb-input"
                  placeholder="例如：工作日晨检"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="wb-field">
                <label htmlFor="rt-cron">调度表达式</label>
                <input
                  id="rt-cron"
                  type="text"
                  className="wb-input"
                  placeholder="0 9 * * 1-5 或 @hourly / daily 09:00"
                  value={schedule}
                  onChange={(e) => setSchedule(e.target.value)}
                />
              </div>
            </div>
            <div className="wb-field">
              <label htmlFor="rt-bot">执行目标 Bot（可选）</label>
              <select
                id="rt-bot"
                className="wb-select"
                value={targetBotId}
                onChange={(e) => setTargetBotId(e.target.value)}
              >
                <option value="">不指定 Bot（仅记录）</option>
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}（@{b.handle}）
                  </option>
                ))}
              </select>
            </div>
            <div className="wb-field">
              <label htmlFor="rt-prompt">执行指令</label>
              <textarea
                id="rt-prompt"
                className="wb-textarea"
                style={{ minHeight: 100 }}
                placeholder="检查昨日变更并给出简短摘要…"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="wb-btn-ghost" onClick={() => setCreating(false)}>
                取消
              </button>
              <button type="button" className="wb-btn-ink" onClick={() => void handleSave()}>
                保存
              </button>
            </div>
          </section>
        )}

        <section className="wb-section">
          <h2 className="wb-section-title">已配置例行任务（{routines.length}）</h2>
          {routines.length === 0 ? (
            <div className="wb-empty">
              <strong>暂无例行任务</strong>
              点击右上角「新建例行任务」添加。
            </div>
          ) : (
            <div className="wb-grant-list">
              {routines.map((rt) => {
                const botId = rt.target?.kind === 'bot' ? rt.target.botId || rt.target.id || '' : '';
                const targetBot = botId ? botById.get(botId) : undefined;
                const lastAt = rt.target?.lastTriggeredAt;
                const lastStatus = rt.target?.lastStatus;
                return (
                  <div key={rt.id} className="wb-list-card">
                    <div className="wb-list-card-main">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <strong>{rt.name}</strong>
                        {targetBot && (
                          <span className="sb-bot-tag" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <BotAvatarBadge avatar={targetBot.avatar} name={targetBot.name} size={14} />
                            <span>{targetBot.name}</span>
                          </span>
                        )}
                      </div>
                      <small>
                        调度：{rt.schedule || '手动'} · {rt.enabled ? '已启用' : '已暂停'} · 最近触发：
                        {formatTriggerTime(lastAt)}
                        {lastStatus ? `（${lastStatus === 'triggered' ? '已派发' : lastStatus === 'failed' ? '失败' : lastStatus}）` : ''}
                      </small>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="wb-btn-ghost"
                        onClick={() => void onUpsert({ ...rt, enabled: !rt.enabled })}
                      >
                        {rt.enabled ? '暂停' : '启用'}
                      </button>
                      <button type="button" className="wb-btn-ghost" onClick={() => void onDelete(rt.id)}>
                        删除
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
