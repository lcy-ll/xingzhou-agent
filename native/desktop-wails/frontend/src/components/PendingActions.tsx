/** 输入区上方的待处理事项区，统一承载权限审批卡片、提问卡片与排队中的补充指令。 */

import { useState } from 'react';
import type { ComposerProps } from './Composer';
import { countDiffLines } from '../format';
import { ChangeCount } from './ChangeSummary';
import { DiffViewer } from './DiffViewer';
import { IconShieldAlert, IconEdit, IconClose } from './Icons';
import { QuestionCard } from './QuestionCard';
import './approvalPreview.css';

/** 待处理事项区属性（从 ComposerProps 抽取）。 */
type Props = Pick<
  ComposerProps,
  'pendingApproval' | 'activeTaskId' | 'onWarn' | 'onResolveApproval' | 'pendingInstructions' | 'onUpdatePending'
>;

/** 渲染当前待审批权限/提问卡片以及支持行内编辑的排队补充指令列表。 */
export function PendingActions({
  pendingApproval,
  activeTaskId,
  onWarn,
  onResolveApproval,
  pendingInstructions,
  onUpdatePending,
}: Props) {
  // 待发指令队列行内编辑状态
  const [editingPendingId, setEditingPendingId] = useState<string | null>(null);
  const [editingPendingText, setEditingPendingText] = useState('');

  return (
    <>
      {/* 安全审批模式下的交互式权限申请卡片 */}
      {pendingApproval?.tool === 'ask_user' && activeTaskId ? (
        <QuestionCard key={pendingApproval.id} request={pendingApproval} taskId={activeTaskId} onWarn={onWarn} />
      ) : (
        pendingApproval &&
        activeTaskId && (
          <div className="approval-card" role="alertdialog" aria-label="权限申请">
            <div className="approval-card-head">
              <span className="approval-title">
                <IconShieldAlert className="ico" />
                <strong>请求{pendingApproval.action}</strong>
              </span>
              <span className="approval-tool-tag">{pendingApproval.tool}</span>
            </div>
            <div className="approval-target">{pendingApproval.target}</div>
            {pendingApproval.detail && <div className="approval-detail">{pendingApproval.detail}</div>}
            {pendingApproval.preview && (
              <details className="approval-diff" open>
                <summary>
                  <span>审批前改动预览</span>
                  <ChangeCount {...countDiffLines(pendingApproval.preview)} />
                  <small>尚未写入磁盘</small>
                </summary>
                <div className="approval-diff-body">
                  <DiffViewer diff={pendingApproval.preview} />
                </div>
              </details>
            )}
            {pendingApproval.noCache && (
              <div className="approval-detail">
                {pendingApproval.allowTaskGrant
                  ? '选择「本任务内允许」后，本次任务后续电脑操控不再逐次弹窗，任务结束自动失效；也可仅允许本次。'
                  : '该操作不可记住授权，每次执行都需确认。'}
              </div>
            )}
            <div className="approval-actions">
              <button
                type="button"
                className="btn-ghost sm"
                onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'deny')}
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn-outline sm"
                onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'allow_once')}
              >
                允许本次
              </button>
              {pendingApproval.allowTaskGrant && (
                <button
                  type="button"
                  className="btn-primary sm"
                  onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'allow_task')}
                >
                  本任务内允许
                </button>
              )}
              {!pendingApproval.noCache && !pendingApproval.allowTaskGrant && (
                <button
                  type="button"
                  className="btn-primary sm"
                  onClick={() => onResolveApproval(activeTaskId, pendingApproval.id, 'allow_category')}
                >
                  本会话允许同类
                </button>
              )}
            </div>
          </div>
        )
      )}

      {/* 待处理补充指令排队栏 */}
      {pendingInstructions.length > 0 && (
        <div className="pending-queue">
          <div className="pending-queue-head">
            <span>待处理指令（{pendingInstructions.length}）</span>
            <small>当前任务完成后自动按序发送</small>
          </div>
          {pendingInstructions.map((item, idx) => {
            const editing = editingPendingId === item.id;
            return (
              <div key={item.id} className="pending-item">
                <span className="pending-idx">{idx + 1}</span>
                {editing ? (
                  <form
                    className="pending-edit-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const next = editingPendingText.trim();
                      if (next) onUpdatePending(item.id, next);
                      setEditingPendingId(null);
                    }}
                  >
                    <input
                      type="text"
                      autoFocus
                      value={editingPendingText}
                      onChange={(e) => setEditingPendingText(e.target.value)}
                    />
                    <button type="submit" className="btn-primary sm">
                      保存
                    </button>
                    <button type="button" className="btn-ghost sm" onClick={() => setEditingPendingId(null)}>
                      取消
                    </button>
                  </form>
                ) : (
                  <>
                    <span className="pending-text">{item.text || `（${item.images.length} 张图片）`}</span>
                    <div className="pending-actions">
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="编辑该补充指令"
                        onClick={() => {
                          setEditingPendingId(item.id);
                          setEditingPendingText(item.text);
                        }}
                      >
                        <IconEdit className="ico sm" />
                      </button>
                      <button
                        type="button"
                        className="icon-btn sm"
                        title="移出队列"
                        onClick={() => onUpdatePending(item.id)}
                      >
                        <IconClose className="ico sm" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
