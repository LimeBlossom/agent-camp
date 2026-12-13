import type { HiveTask } from './hive';
import { priorityError, readPriority } from '../shared/taskPriority';

type TaskPatch = Partial<Omit<HiveTask, 'id'>>;

export interface PatchTaskHive {
  enabled(): boolean;
  patchTask(id: string, patch: TaskPatch, opts: { actor: string }): boolean;
}

/** The hive:patchTask IPC handler: Lime's card edits from the kanban. */
export function patchTaskFromUi(hive: PatchTaskHive, id: unknown, patch: unknown): { ok: boolean; error?: string } {
  if (typeof id !== 'string' || !id || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'invalid task patch' };
  }
  if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
  const taskPatch = { ...patch } as TaskPatch;
  if (taskPatch.priority !== undefined) {
    const priority = readPriority(taskPatch.priority);
    if (!priority) return { ok: false, error: priorityError() };
    taskPatch.priority = priority;
  }
  // Lime's own edit: freezing a doing card here interrupts its assignee.
  return { ok: hive.patchTask(id, taskPatch, { actor: 'lime' }) };
}
