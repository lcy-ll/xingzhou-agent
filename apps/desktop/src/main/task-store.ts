import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DiffFile, PendingInstruction, TaskEvent, TaskRecord, TranscriptEvent } from '@xingzhou/protocol';
import { emptySidebar, isTranscriptEvent, type DesktopProject, type SidebarLayout, type TaskCheckEvent } from '../shared/desktop';
import type { ChatImages } from './chat-images';

export type ConversationTurn = { role: 'user' | 'assistant'; content: string; imageIds?: string[] };

export type ProjectResult = {
  project: DesktopProject & { directoryKey: string };
  latestCheck?: TaskCheckEvent;
  files: DiffFile[];
  /** 切换项目后，同一会话的其他项目使用各自的备份目录。旧任务沿用任务 ID。 */
  journalId?: string;
  /** 新版任务备份目录的 dev:ino。目录路径只按本机 userData 与任务 ID 推导。 */
  journalKey?: string;
  projectTerminalSeq?: number | null;
};

export type SavedProjectResult = ProjectResult & { pendingInstructions?: PendingInstruction[] };

export type TaskSnapshot = ProjectResult & {
  record: TaskRecord;
  lastSeq: number;
  resultRevision: number;
  previousProjects?: SavedProjectResult[];
  /** 已结算轮次的精简对话历史，用于跨重启继续同任务追问。 */
  conversation?: ConversationTurn[];
  legacyTranscriptTruncated?: boolean;
  legacyConversation?: ConversationTurn[] | null;
};

const version = 1;

function transaction(db: DatabaseSync, write: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function openTaskStore(path: string, eventLimit: number) {
  const exists = existsSync(path);
  if (!exists && ['-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix))) {
    throw new Error('任务数据库主文件缺失，仍有 SQLite 日志文件。');
  }
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL');
    if (exists) {
      if (db.prepare('PRAGMA user_version').get()?.user_version !== version) {
        throw new Error('任务数据库版本不受支持。');
      }
      if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok'
          || db.prepare('PRAGMA foreign_key_check').get()) {
        throw new Error('任务数据库完整性检查失败。');
      }
    } else {
      transaction(db, () => db.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY NOT NULL,
          snapshot TEXT NOT NULL CHECK (json_valid(snapshot))
        ) STRICT;
        CREATE TABLE task_events (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq > 0),
          event TEXT NOT NULL CHECK (json_valid(event)),
          PRIMARY KEY (task_id, seq)
        ) STRICT, WITHOUT ROWID;
        PRAGMA user_version = ${version};
      `));
    }
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
      throw new Error('无法为任务数据库启用 WAL。');
    }

    if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_transcript'").get()) {
      transaction(db, () => db.exec(`
        CREATE TABLE task_transcript (
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq > 0),
          event TEXT NOT NULL CHECK (json_valid(event)),
          PRIMARY KEY (task_id, seq)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO task_transcript (task_id, seq, event)
          SELECT task_id, seq, event FROM task_events
          WHERE json_extract(event, '$.type') IN ('user_message', 'text_delta', 'terminal');
        UPDATE tasks SET snapshot = json_set(snapshot,
          '$.legacyTranscriptTruncated', json('true'), '$.legacyConversation', json_extract(snapshot, '$.conversation'))
        WHERE (SELECT min(seq) FROM task_events WHERE task_id = tasks.id) > 1;
      `));
    }

    const list = db.prepare('SELECT id, snapshot FROM tasks ORDER BY rowid');
    const readEvents = db.prepare('SELECT event FROM task_events WHERE task_id = ? ORDER BY seq');
    const upsert = db.prepare(`
      INSERT INTO tasks (id, snapshot) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot
    `);
    const insertEvent = db.prepare('INSERT INTO task_events (task_id, seq, event) VALUES (?, ?, ?)');
    const insertTranscript = db.prepare('INSERT INTO task_transcript (task_id, seq, event) VALUES (?, ?, ?)');
    const readTranscript = db.prepare('SELECT event FROM task_transcript WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?');
    const unfinishedTranscript = db.prepare(`
      SELECT event FROM task_transcript WHERE task_id = ? AND seq > COALESCE((
        SELECT max(seq) FROM task_transcript WHERE task_id = ? AND json_extract(event, '$.type') = 'terminal'
      ), 0) ORDER BY seq
    `);
    const trimEvents = db.prepare('DELETE FROM task_events WHERE task_id = ? AND seq <= ?');
    const deleteTask = db.prepare('DELETE FROM tasks WHERE id = ?');
    db.exec(`CREATE TABLE IF NOT EXISTS sidebar (
      id INTEGER PRIMARY KEY CHECK (id = 1), layout TEXT NOT NULL CHECK (json_valid(layout))
    ) STRICT`);
    const readSidebar = db.prepare('SELECT layout FROM sidebar WHERE id = 1');
    const writeSidebar = db.prepare('INSERT INTO sidebar VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET layout = excluded.layout');
    db.exec(`CREATE TABLE IF NOT EXISTS task_images (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      data_url TEXT NOT NULL,
      PRIMARY KEY (task_id, id)
    ) STRICT, WITHOUT ROWID`);
    const readImage = db.prepare('SELECT data_url FROM task_images WHERE task_id = ? AND id = ?');
    const insertImage = db.prepare('INSERT INTO task_images (task_id, id, data_url) VALUES (?, ?, ?)');
    const copyImages = db.prepare('INSERT INTO task_images (task_id, id, data_url) SELECT ?, id, data_url FROM task_images WHERE task_id = ?');

    return {
      loadSidebar(): SidebarLayout {
        const row = readSidebar.get();
        return row ? JSON.parse(row.layout as string) : emptySidebar;
      },
      saveSidebar(layout: SidebarLayout) {
        writeSidebar.run(JSON.stringify(layout));
      },
      load() {
        return list.all().map(({ id, snapshot }) => {
          const task = JSON.parse(snapshot as string) as TaskSnapshot;
          const events = readEvents.all(id).map(({ event }) => JSON.parse(event as string) as TaskEvent);
          if (task.record.id !== id || !Number.isSafeInteger(task.lastSeq)
              || events.length === 0 || events.some((event, i) =>
                event.taskId !== id || event.seq !== task.lastSeq - events.length + i + 1)) {
            throw new Error('任务数据库的事件序号不一致。');
          }
          return { ...task, events };
        });
      },
      transcript(taskId: string, afterSeq: number, limit: number) {
        return readTranscript.all(taskId, afterSeq, limit).map(({ event }) => JSON.parse(event as string) as TranscriptEvent);
      },
      unfinishedTranscript(taskId: string) {
        return unfinishedTranscript.all(taskId, taskId).map(({ event }) => JSON.parse(event as string) as TranscriptEvent);
      },
      images(taskId: string, ids: readonly string[]): ChatImages {
        return Object.fromEntries(ids.flatMap(id => {
          const image = readImage.get(taskId, id)?.data_url;
          return typeof image === 'string' ? [[id, image]] : [];
        }));
      },
      save(snapshot: TaskSnapshot, events: TaskEvent[], layout?: SidebarLayout, attachments?: { add?: ChatImages; copyFrom?: string }) {
        const { project, record, lastSeq, resultRevision, latestCheck, files, journalId, journalKey, projectTerminalSeq, previousProjects, conversation,
          legacyTranscriptTruncated, legacyConversation } = snapshot;
        transaction(db, () => {
          upsert.run(record.id, JSON.stringify({
            project, record, lastSeq, resultRevision, latestCheck, files, journalId, journalKey, projectTerminalSeq, previousProjects, conversation,
            legacyTranscriptTruncated, legacyConversation,
          } satisfies TaskSnapshot));
          for (const [id, dataUrl] of Object.entries(attachments?.add ?? {})) insertImage.run(record.id, id, dataUrl);
          if (attachments?.copyFrom) copyImages.run(record.id, attachments.copyFrom);
          for (const event of events) {
            const json = JSON.stringify(event);
            insertEvent.run(record.id, event.seq, json);
            if (isTranscriptEvent(event)) insertTranscript.run(record.id, event.seq, json);
          }
          trimEvents.run(record.id, lastSeq - eventLimit);
          if (layout) writeSidebar.run(JSON.stringify(layout));
        });
      },
      prune(ids: string[], layout?: SidebarLayout) {
        const deleted: string[] = [];
        transaction(db, () => {
          for (const id of ids) {
            if (deleteTask.run(id).changes === 1) deleted.push(id);
          }
          if (layout) writeSidebar.run(JSON.stringify(layout));
        });
        return deleted;
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
