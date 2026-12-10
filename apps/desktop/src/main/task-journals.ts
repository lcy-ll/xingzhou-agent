import { dirname } from 'node:path';
import { journalDirectories } from './journal-directories';
import type { TaskSnapshot } from './task-store';

const taskIdPattern = /^task_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function reference(task: TaskSnapshot) {
  return { id: task.record.id, projectDir: task.project.dir, projectDirectoryKey: task.project.directoryKey };
}

export function taskJournals(tasksFile: string) {
  const journals = journalDirectories(dirname(tasksFile), 'task-journals', 'task-journal.key', taskIdPattern);
  return {
    create: (task: TaskSnapshot) => journals.create(reference(task)),
    open: (task: TaskSnapshot, key: string) => journals.open(reference(task), key),
    remove: (task: TaskSnapshot, key: string) => journals.remove(reference(task), key),
  };
}
