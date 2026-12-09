import { useMemo, useState } from 'react';
import type { TaskRecord, TaskStatus } from '@xingzhou/protocol';
import './board.css';

export type BoardProject = { name: string; dir: string };

export type TaskBoardProps = {
  tasks: TaskRecord[];
  projects?: BoardProject[];
  demo?: boolean;
  busy?: boolean;
  onOpen: (taskId: string) => void;
  onStop?: (taskId: string) => void;
  onNew?: () => void;
};

const columns = [
  { key: 'queued', label: '排队', hint: '有空位就自动开始' },
  { key: 'running', label: '运行中', hint: '正在改文件、跑检查' },
  { key: 'waiting_input', label: '等你答复', hint: '停下来问你一句' },
  { key: 'done', label: '已结束', hint: '完成、失败或已停止' },
] as const;

type ColumnKey = (typeof columns)[number]['key'];

const columnOf: Record<TaskStatus, ColumnKey> = {
  queued: 'queued',
  running: 'running',
  waiting_input: 'waiting_input',
  completed: 'done',
  failed: 'done',
  cancelled: 'done',
  interrupted: 'done',
};

const statusLabels: Record<TaskStatus, string> = {
  queued: '排队', running: '运行', waiting_input: '待答复',
  completed: '完成', failed: '失败', cancelled: '已停止', interrupted: '中断',
};

const isActive = (status: TaskStatus) => status === 'queued' || status === 'running' || status === 'waiting_input';
const shortDir = (dir: string) => dir.split('/').filter(Boolean).at(-1) ?? dir;
const clock = (at: string) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

export function TaskBoard({ tasks, projects = [], demo = false, busy = false, onOpen, onStop, onNew }: TaskBoardProps) {
  const [filter, setFilter] = useState<string>('all');
  const names = useMemo(() => new Map(projects.map(item => [item.dir, item.name])), [projects]);
  const dirs = useMemo(() => [...new Set(tasks.map(task => task.projectDir))], [tasks]);
  const visible = filter === 'all' ? tasks : tasks.filter(task => task.projectDir === filter);
  const grouped = useMemo(() => {
    const map: Record<ColumnKey, TaskRecord[]> = { queued: [], running: [], waiting_input: [], done: [] };
    for (const task of visible) map[columnOf[task.status]].push(task);
    for (const key of Object.keys(map) as ColumnKey[]) {
      map[key].sort((a, b) => (key === 'done' ? b.updatedAt.localeCompare(a.updatedAt) : a.createdAt.localeCompare(b.createdAt)));
    }
    return map;
  }, [visible]);

  return <section className="board" aria-label="任务看板">
    <header className="board-head">
      <div className="board-title">
        <h2>任务看板</h2>
        {onNew && <button type="button" className="board-new" disabled={busy} onClick={onNew} aria-label="新建任务">＋ 新任务</button>}
      </div>
      <div className="board-filters" role="group" aria-label="按项目筛选">
        <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
          全部项目<small>{tasks.length}</small>
        </button>
        {dirs.map(dir => <button key={dir} type="button" aria-pressed={filter === dir} onClick={() => setFilter(dir)}>
          {names.get(dir) ?? shortDir(dir)}<small>{tasks.filter(task => task.projectDir === dir).length}</small>
        </button>)}
      </div>
    </header>

    <div className="board-columns">
      {columns.map(column => <section key={column.key} className={`board-column ${column.key}`} aria-label={column.label}>
        <header>
          <h3>{column.label}</h3>
          <span className="board-count">{grouped[column.key].length}</span>
          <p>{!demo && column.key === 'waiting_input' ? '真实任务暂不支持中途答复' : column.hint}</p>
        </header>
        <div className="board-cards">
          {grouped[column.key].map(task => {
            const isolated = task.workspaceDir !== task.projectDir;
            return <article key={task.id} className="board-card">
              <div className="board-card-top">
                <span className="board-project">{names.get(task.projectDir) ?? shortDir(task.projectDir)}</span>
                <span className={`board-copy ${isolated ? 'isolated' : ''}`} title={task.workspaceDir}>
                  {demo ? '模拟结果' : isolated ? `独立副本 · ${shortDir(task.workspaceDir)}` : '原地修改'}
                </span>
              </div>
              <button type="button" className="board-open" onClick={() => onOpen(task.id)} disabled={busy}>
                {task.prompt}
              </button>
              <footer>
                <span className={`board-status ${task.status}`}><i />{statusLabels[task.status]}</span>
                <span className="board-meta">{task.id} · {clock(task.updatedAt)}</span>
                {isActive(task.status) && onStop && <button type="button" className="board-stop" disabled={busy}
                  aria-label={`停止任务 ${task.id}`} onClick={() => onStop(task.id)}>停止</button>}
              </footer>
            </article>;
          })}
          {grouped[column.key].length === 0 && <p className="board-empty">没有任务</p>}
        </div>
      </section>)}
    </div>
  </section>;
}
