/** 工作流页面壳与库入口：本阶段接通 Workflow/Task 表与基础 CRUD，完整 YAML 执行引擎在下一阶段接入。 */

import { useState } from 'react';
import type { WorkflowRecord, WorkflowTaskRecord } from './types';

interface Props {
  workflows: WorkflowRecord[];
  tasks: WorkflowTaskRecord[];
  onCreate: (name: string, yaml: string) => Promise<WorkflowRecord>;
  onDelete: (id: string) => Promise<void>;
}

const SAMPLE_YAML = `name: code-review
steps:
  - id: review
    role: reviewer
    mode: read_only
`;

export function WorkflowsPage({ workflows, tasks, onCreate, onDelete }: Props) {
  const [name, setName] = useState('');
  const [yaml, setYaml] = useState(SAMPLE_YAML);
  const [creating, setCreating] = useState(false);

  const handleCreate = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    await onCreate(trimmed, yaml);
    setName('');
    setCreating(false);
  };

  return (
    <div className="wb-page">
      <div className="wb-page-inner">
        <header className="wb-page-head">
          <div>
            <h1>工作流</h1>
            <p>定义可复用的项目级多步骤任务流程。本阶段已就绪表结构与工作流库入口，执行引擎将在下一阶段上线。</p>
          </div>
          <button type="button" className="wb-btn-ink" onClick={() => setCreating((v) => !v)}>
            {creating ? '收起' : '＋ 新建工作流'}
          </button>
        </header>

        {creating && (
          <section className="wb-section">
            <div className="wb-field">
              <label htmlFor="wf-name">工作流名称</label>
              <input
                id="wf-name"
                type="text"
                className="wb-input"
                placeholder="例如：提交前审查"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="wb-field">
              <label htmlFor="wf-yaml">定义草案（YAML）</label>
              <textarea
                id="wf-yaml"
                className="wb-textarea"
                style={{ minHeight: 140, fontFamily: 'var(--mono, ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace)' }}
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="wb-btn-ghost" onClick={() => setCreating(false)}>
                取消
              </button>
              <button type="button" className="wb-btn-ink" onClick={() => void handleCreate()}>
                保存到工作流库
              </button>
            </div>
          </section>
        )}

        <section className="wb-section">
          <h2 className="wb-section-title">工作流库（{workflows.length}）</h2>
          {workflows.length === 0 ? (
            <div className="wb-empty">
              <strong>还没有保存的工作流</strong>
              先在上方创建工作流草案；YAML 审批、并行工作树与人工决策门将在下一阶段接入。
            </div>
          ) : (
            <div className="wb-grant-list">
              {workflows.map((wf) => (
                <div key={wf.id} className="wb-list-card">
                  <div className="wb-list-card-main">
                    <strong>{wf.name}</strong>
                    <small>
                      {wf.source} · hash {wf.hash.slice(0, 8)} · {wf.enabled ? '已启用' : '已停用'}
                    </small>
                  </div>
                  <button type="button" className="wb-btn-ghost" onClick={() => void onDelete(wf.id)}>
                    删除
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="wb-section">
          <h2 className="wb-section-title">工作流任务（{tasks.length}）</h2>
          {tasks.length === 0 ? (
            <div className="wb-empty">暂无工作流任务记录。</div>
          ) : (
            <div className="wb-grant-list">
              {tasks.map((t) => (
                <div key={t.id} className="wb-list-card">
                  <div className="wb-list-card-main">
                    <strong>{t.title}</strong>
                    <small>{t.projectPath || '无项目'} · {t.status}</small>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
