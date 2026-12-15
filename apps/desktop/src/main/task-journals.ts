import { dirname } from 'node:path';
import { journalDirectories } from './journal-directories';
import type { TaskSnapshot } from './task-store';

const taskIdPattern = /^task_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type JournalOwner = Pick<TaskSnapshot, 'record' | 'project' | 'journalId'>;

function reference(task: JournalOwner) {
  return { id: task.journalId ?? task.record.id, projectDir: task.project.dir, projectDirectoryKey: task.project.directoryKey };
}

export function taskJournals(tasksFile: string) {
  const journals = journalDirectories(dirname(tasksFile), 'task-journals', 'task-journal.key', taskIdPattern);
  return {
    create: (task: JournalOwner) => journals.create(reference(task)),
    open: (task: JournalOwner, key: string) => journals.open(reference(task), key),
    remove: (task: JournalOwner, key: string) => journals.remove(reference(task), key),
  };
}
