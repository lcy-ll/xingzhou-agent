/** 模型主动提问（ask_user）交互卡片，支持单选、多选或跳过并将答案回传引擎。 */

import { useState } from 'react';
import { engineCall } from '../bridge';
import type { ApprovalRequest } from '../types';

/** 提问卡片属性。 */
interface Props {
  request: ApprovalRequest;
  taskId: string;
  onWarn: (text: string) => void;
}

/** 展示模型向用户发起的选择题卡片并提交用户答复。 */
export function QuestionCard({ request, taskId, onWarn }: Props) {
  const [chosen, setChosen] = useState<string[]>([]);
  // 将用户勾选结果提交给引擎的 task.answer 接口
  async function answer(answers: string[]) {
    try {
      await engineCall('task.answer', { taskId, questionId: request.id, answers });
    } catch (error) {
      onWarn(String(error));
    }
  }
  return (
    <div className="approval-card">
      <strong>{request.target}</strong>
      {request.options?.map((option) => (
        <label className="mac-check" key={option}>
          <input
            type={request.multiple ? 'checkbox' : 'radio'}
            checked={chosen.includes(option)}
            onChange={(event) => {
              if (!request.multiple) setChosen([option]);
              else setChosen(event.target.checked ? [...chosen, option] : chosen.filter((x) => x !== option));
            }}
          />
          {option}
        </label>
      ))}
      <div className="approval-actions">
        <button className="btn-ghost sm" onClick={() => answer([])}>
          跳过
        </button>
        <button className="btn-primary sm" disabled={!chosen.length} onClick={() => answer(chosen)}>
          继续
        </button>
      </div>
    </div>
  );
}
