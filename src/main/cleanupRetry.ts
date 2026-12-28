/**
 * Closeouts kept only because the worktree was in use or its files were still being compared
 * with the main checkout. Each is stored under the hive root and run again on a later beat, so
 * the tree is removed once it is free and confirmed. An entry leaves the file when the closeout
 * removes the tree, keeps it for any other reason, or has waited CLEANUP_RETRY_GIVE_UP_MS.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CleanupResult } from './approvedMerge';

export const CLEANUP_RETRY_FILE = 'cleanup-retry.json';
export const CLEANUP_RETRY_EVERY_MS = 10 * 60_000;
export const CLEANUP_RETRY_GIVE_UP_MS = 7 * 24 * 3_600_000;

export interface PendingCleanup {
  id: string | null; repo: string; worktree: string; branch: string; target: string; head: string; workerId: string;
  /** The kind of closeout, as in CloseoutOptions. */
  picked?: boolean; handoff?: boolean; dropped?: boolean; source?: string;
  firstAt: number;
}

/** The same closeout can succeed later with nobody changing the tree. */
export const canRetryCleanup = (r: CleanupResult): boolean => r.inUse === true || r.comparing === true;

export interface CleanupRetryOutcome { entry: PendingCleanup; result: CleanupResult | null; gaveUp: boolean }

const isEntry = (v: unknown): v is PendingCleanup => {
  const o = v as Record<string, unknown> | null;
  return !!o && typeof o === 'object' && ['repo', 'worktree', 'branch', 'target', 'head', 'workerId'].every((k) => typeof o[k] === 'string') && typeof o.firstAt === 'number';
};

export function readPendingCleanups(root: string): PendingCleanup[] {
  const path = join(root, CLEANUP_RETRY_FILE);
  try {
    if (!existsSync(path)) return [];
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(raw) ? raw.filter(isEntry) : [];
  } catch { return []; }
}

function writePendingCleanups(root: string, list: readonly PendingCleanup[]): void {
  const path = join(root, CLEANUP_RETRY_FILE);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(list));
  renameSync(tmp, path);
}

/** Stores a closeout to run again; a second one for the same worktree replaces the first but keeps its age. */
export function addPendingCleanup(root: string, entry: Omit<PendingCleanup, 'firstAt'>, nowMs: number): void {
  const list = readPendingCleanups(root);
  const prior = list.find((p) => p.worktree === entry.worktree);
  writePendingCleanups(root, [...list.filter((p) => p !== prior), { ...entry, firstAt: prior?.firstAt ?? nowMs }]);
}

/** Runs every stored closeout once. Only one still in use or being compared, and younger than the give-up age, stays stored. */
export function retryPendingCleanups(root: string, nowMs: number, run: (p: PendingCleanup) => CleanupResult): CleanupRetryOutcome[] {
  const list = readPendingCleanups(root);
  if (!list.length) return [];
  const out: CleanupRetryOutcome[] = [];
  const keep: PendingCleanup[] = [];
  for (const entry of list) {
    if (nowMs - entry.firstAt >= CLEANUP_RETRY_GIVE_UP_MS) { out.push({ entry, result: null, gaveUp: true }); continue; }
    let result: CleanupResult;
    try { result = run(entry); } catch (e) { result = { removed: false, reason: String((e as Error)?.message ?? e) }; }
    out.push({ entry, result, gaveUp: false });
    if (canRetryCleanup(result)) keep.push(entry);
  }
  writePendingCleanups(root, keep);
  return out;
}