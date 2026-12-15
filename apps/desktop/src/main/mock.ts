import type { DiffFile, TaskEvent, TaskEventData, TaskRecord, TaskStatus } from '@xingzhou/protocol';
import { demoConcurrency, demoProjects, isActive, isTranscriptEvent, type DesktopTasks, type UndoPreview } from '../shared/desktop';

type MockTask = {
  record: TaskRecord;
  events: TaskEvent[];
  files: DiffFile[];
  undone: boolean;
  conflict: boolean;
  planOnly?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const exampleFiles: DiffFile[] = [
  { path: 'src/tasks/queue.ts', diff: [
    '@@ -12,5 +12,6 @@ export function enqueue(task: Task) {',
    '   const waiting = queue.filter(isWaiting);',
    '-  queue.push(task);',
    '+  const queuedTask = { ...task, position: waiting.length + 1 };',
    '+  queue.push(queuedTask);',
    '   notifyListeners();',
    '-  return task;',
    '+  return queuedTask;',
    ' }',
  ].join('\n') },
  { path: 'src/tasks/queue.test.ts', diff: [
    '@@ -26,1 +26,5 @@ describe("queue", () => {',
    ' });',
    '+',
    '+it("reports the next queue position", () => {',
    '+  expect(enqueue(makeTask()).position).toBe(1);',
    '+});',
    '',
  ].join('\n') },
];

function reverseDiff(file: DiffFile): DiffFile {
  return {
    path: file.path,
    diff: file.diff.split('\n').map(line => {
      if (line.startsWith('+')) return '-' + line.slice(1);
      if (line.startsWith('-')) return '+' + line.slice(1);
      return line.replace(/^@@ (-\S+) (\+\S+) @@/, (_, oldRange: string, newRange: string) =>
        `@@ -${newRange.slice(1)} +${oldRange.slice(1)} @@`);
    }).join('\n'),
  };
}

export function createMockTasks(): Omit<DesktopTasks, 'startChat'> {
  const tasks = new Map<string, MockTask>();
  let counter = 0;
  let dispatchTimer: ReturnType<typeof setTimeout> | undefined;

  function emit<K extends keyof TaskEventData>(task: MockTask, type: K, data: TaskEventData[K]) {
    const at = new Date().toISOString();
    task.record.updatedAt = at;
    task.events.push({ taskId: task.record.id, seq: task.events.length + 1, at, type, data } as TaskEvent);
  }

  function changeStatus(task: MockTask, status: TaskStatus) {
    task.record.status = status;
    emit(task, 'status', { status });
  }

  function create(projectDir: string, prompt: string) {
    const id = `XZ-${String(++counter).padStart(3, '0')}`;
    const now = new Date().toISOString();
    const task: MockTask = {
      record: { id, projectDir, prompt, status: 'queued', workspaceDir: `${projectDir}/.workspaces/${id}`, createdAt: now, updatedAt: now },
      events: [], files: [], undone: false, conflict: false,
    };
    tasks.set(id, task);
    changeStatus(task, 'queued');
    return task;
  }

  function find(id: string) {
    const task = tasks.get(id);
    if (!task) throw new Error('任务不存在。');
    return task;
  }

  function changes(task: MockTask) {
    task.files = exampleFiles;
    for (const file of task.files) emit(task, 'file_changed', { path: file.path, change: 'modified' });
  }

  function finish(task: MockTask, status: 'completed' | 'cancelled') {
    clearTimeout(task.timer);
    changeStatus(task, status);
    emit(task, 'terminal', { status });
    schedule();
  }

  function complete(task: MockTask) {
    emit(task, 'check_result', { name: 'TypeScript 类型检查', passed: true, detail: '所有类型检查通过' });
    emit(task, 'check_result', { name: '任务队列测试', passed: true, detail: '8 项测试通过' });
    finish(task, 'completed');
  }

  function begin(task: MockTask) {
    changeStatus(task, 'running');
    if (task.planOnly) {
      emit(task, 'text_delta', { text: '模拟计划：先定位相关实现与测试，再列出改动步骤和验收场景。本轮保持只读。' });
      finish(task, 'completed');
      return;
    }
    emit(task, 'text_delta', { text: '已创建模拟工作区，正在分析指令。' });
    emit(task, 'tool_started', { toolCallId: 'scan', tool: '扫描项目文件' });
    task.timer = setTimeout(() => {
      emit(task, 'tool_result', { toolCallId: 'scan', output: '已定位队列实现与测试文件。' });
      changes(task);
      emit(task, 'text_delta', { text: '已生成示例变更。请确认是否继续执行检查。' });
      changeStatus(task, 'waiting_input');
    }, 3400);
  }

  function schedule() {
    if (dispatchTimer) return;
    dispatchTimer = setTimeout(() => {
      dispatchTimer = undefined;
      const entries = [...tasks.values()];
      const occupied = entries.filter(({ record }) => record.status === 'running' || record.status === 'waiting_input').length;
      entries.filter(({ record }) => record.status === 'queued').slice(0, Math.max(0, demoConcurrency - occupied)).forEach(begin);
    }, 1000);
  }

  const stopped = create(demoProjects[0].dir, '梳理失败任务的日志字段');
  finish(stopped, 'cancelled');
  const example = create(demoProjects[0].dir, '为任务队列添加位置反馈');
  changeStatus(example, 'running');
  emit(example, 'text_delta', { text: '已为排队任务补充位置反馈，并更新了队列测试。' });
  changes(example);
  complete(example);
  example.conflict = true;

  function preview(task: MockTask): UndoPreview {
    if (task.record.status !== 'completed' || task.undone || task.files.length === 0) {
      return { kind: 'unavailable', reason: '当前任务没有可撤销的已完成变更。' };
    }
    const files = task.files.map(reverseDiff);
    if (task.conflict) {
      return { kind: 'conflict', files, conflicts: [
        { path: task.files[0].path, reason: '此文件在任务完成后有更新，直接撤销会覆盖后续修改。' },
      ] };
    }
    return { kind: 'ready', files };
  }

  return {
    async listTasks({ projectDir }) {
      return { tasks: [...tasks.values()].map(task => task.record).filter(record => !projectDir || record.projectDir === projectDir).reverse() };
    },
    async startTask({ projectDir, prompt, planOnly }) {
      if (!demoProjects.some(project => project.dir === projectDir) || typeof prompt !== 'string' || !prompt.trim()) {
        throw new Error('请选择项目并填写任务指令。');
      }
      const task = create(projectDir, prompt.trim());
      task.planOnly = planOnly === true;
      schedule();
      return { task: task.record };
    },
    async getEvents({ taskId, afterSeq }) {
      const task = find(taskId);
      return { events: task.events.filter(event => event.seq > afterSeq), nextSeq: task.events.length };
    },
    async getTranscript({ taskId, afterSeq, limit = 100 }) {
      const matching = find(taskId).events.filter(isTranscriptEvent).filter(event => event.seq > afterSeq);
      const events = matching.slice(0, limit);
      return { events, nextSeq: events.at(-1)?.seq ?? afterSeq, hasMore: matching.length > events.length };
    },
    async updatePendingInstruction() {
      throw new Error('演示任务没有可编辑的排队指令。');
    },
    async getDiff({ taskId }) {
      const task = find(taskId);
      return { files: task.undone ? [] : task.files };
    },
    async cancelTask({ taskId }) {
      const task = find(taskId);
      if (isActive(task.record.status)) finish(task, 'cancelled');
      return { task: task.record };
    },
    async replyToTask({ taskId, message }) {
      const task = find(taskId);
      if (task.record.status !== 'waiting_input' || typeof message !== 'string' || !message.trim()) {
        throw new Error('任务正在等待有效答复时才可发送。');
      }
      emit(task, 'text_delta', { text: `收到答复：${message.trim()}` });
      changeStatus(task, 'running');
      task.timer = setTimeout(() => complete(task), 1700);
      return { task: task.record };
    },
    async previewUndo({ taskId }) {
      return preview(find(taskId));
    },
    async undoTask({ taskId }) {
      const task = find(taskId);
      if (preview(task).kind !== 'ready') return { taskId, undone: false };
      task.undone = true;
      emit(task, 'text_delta', { text: '已撤销模拟变更。' });
      return { taskId, undone: true };
    },
  };
}
