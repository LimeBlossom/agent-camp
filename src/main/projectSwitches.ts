import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cardHeldOff, RULINGS_PROJECT, switchedOffAfter, type ProjectSwitches, type ProjectSwitchState } from '../shared/projectSwitches';

import type { TestsReady } from './testsCheckpoint';

export const PROJECT_SWITCHES_FILE = 'project-switches.json';

/** Per hive root: the file version read last and the last good list, kept while the file does not read. */
const readings = new Map<string, { version: string; value: ProjectSwitches; good?: readonly string[] }>();

export function readProjectSwitches(root: string | null | undefined): ProjectSwitches {
  if (!root) return { off: [] };
  const path = join(root, PROJECT_SWITCHES_FILE);
  const last = readings.get(root);
  let version: string;
  try {
    const s = statSync(path);
    version = `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { readings.delete(root); return { off: [] }; }
    return faulted(last?.good, (e as Error).message);
  }
  if (last?.version === version) return last.value;
  let value: ProjectSwitches;
  try {
    const off = (JSON.parse(readFileSync(path, 'utf8')) as { off?: unknown } | null)?.off;
    if (!Array.isArray(off) || !off.every((p) => typeof p === 'string')) throw new Error('"off" is not a list of project names');
    value = { off };
  } catch (e) {
    // Not cached: a read that failed once is tried again.
    return faulted(last?.good, (e as Error).message);
  }
  readings.set(root, { version, value, good: value.off });
  return value;
}

const faulted = (good: readonly string[] | undefined, why: string): ProjectSwitches =>
  good ? { off: good, fault: `${PROJECT_SWITCHES_FILE}: ${why}` } : { off: [], holdAll: true, fault: `${PROJECT_SWITCHES_FILE}: ${why}` };

/** The folders that may hold a held card's unfinished work: the scratch clean-up removes and moves none of them. */
export function heldWorkPaths(root: string, tasks: readonly unknown[], scratch: string): string[] {
  const switches = readProjectSwitches(root);
  return tasks.flatMap((t) => {
    const c = t as { status?: unknown; assignee?: unknown; testsReady?: { worktree?: unknown } } | null;
    if (!c || c.status === 'done' || !cardHeldOff(c, switches, () => tasks)) return [];
    const own = typeof c.assignee === 'string' && /^[\w-]+$/.test(c.assignee) ? [join(scratch, c.assignee), join(scratch, 'worktrees', c.assignee)] : [];
    return typeof c.testsReady?.worktree === 'string' ? [...own, c.testsReady.worktree] : own;
  });
}

const CHECKPOINT_WAITS_FILE = 'project-switch-waits.json';

/** Where the tests checkpoint keeps the waits a switch holds, so they outlive a Camp restart. */
export function checkpointWaits(root: () => string | null) {
  return {
    load(): [string, { cardId: string; ready: TestsReady }][] {
      const dir = root();
      if (!dir) return [];
      try {
        const rows = JSON.parse(readFileSync(join(dir, CHECKPOINT_WAITS_FILE), 'utf8')) as unknown;
        return Array.isArray(rows) ? rows.filter((r) => typeof r?.[0] === 'string' && typeof r[1]?.cardId === 'string' && typeof r[1].ready?.head === 'string') : [];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[project-switches]', CHECKPOINT_WAITS_FILE, e);
        return [];
      }
    },
    save(rows: [string, { cardId: string; ready: TestsReady }][]): void {
      const dir = root();
      if (!dir) return;
      const path = join(dir, CHECKPOINT_WAITS_FILE);
      try {
        writeFileSync(path + '.tmp', JSON.stringify(rows));
        renameSync(path + '.tmp', path);
      } catch (e) { console.error('[project-switches]', CHECKPOINT_WAITS_FILE, e); }
    }
  };
}

export function projectSwitchState(root: string | null, valid: readonly string[]): ProjectSwitchState {
  return { ...readProjectSwitches(root), projects: valid.filter((p) => p !== RULINGS_PROJECT) };
}

/** Applies one change and saves it; the list before and after for the log, or why it was refused. */
export function writeProjectSwitches(root: string, change: unknown, valid: readonly string[], setBy: string): { off: string[]; previous: readonly string[] } | { error: string } {
  const now = readProjectSwitches(root);
  const next = switchedOffAfter(now, change, valid.filter((p) => p !== RULINGS_PROJECT));
  if ('error' in next) return next;
  const path = join(root, PROJECT_SWITCHES_FILE);
  writeFileSync(path + '.tmp', JSON.stringify({ off: next.off, setAt: new Date().toISOString(), setBy }));
  renameSync(path + '.tmp', path);
  return { off: next.off, previous: now.off };
}
