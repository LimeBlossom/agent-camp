/**
 * Which entries of a worktree's `git status` are regenerable noise rather than work.
 * A tree whose only changes are noise counts as clean for removal: Unity rewrites .meta
 * files on import, embeds a copy of every package it resolves, and rewrites
 * packages-lock.json, and all of it comes back on the next import.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { REGENERABLE_DIRS } from './worktreeCloseout';

export interface StatusEntry { xy: string; path: string }

/** Sources in packages-lock.json that Unity resolves again on import; an embedded or local one is the repo's own. */
const RESOLVABLE_SOURCES = new Set(['registry', 'git', 'builtin']);
const PACKAGES_DIR = 'Packages/';
const PACKAGES_LOCK = 'Packages/packages-lock.json';
const UNTRACKED = '??';
/** Modified in the working tree only: nothing staged. */
const MODIFIED_UNSTAGED = ' M';

export const STATUS_ARGS = ['status', '--porcelain', '-z', '--untracked-files=all'];
/** Tracked .meta files whose guid line changed. A changed guid breaks every reference to the asset, so it is work. */
export const GUID_CHANGED_ARGS = ['diff', '--name-only', '-z', '-G^guid:', '--', '*.meta'];
export const HEAD_LOCK_ARGS = ['show', `HEAD:${PACKAGES_LOCK}`];

/** `git status --porcelain -z` output as entries; a rename or copy keeps its new path and drops the old one. */
export function parseStatusZ(out: string): StatusEntry[] {
  const parts = out.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    const xy = rec.slice(0, 2);
    entries.push({ xy, path: rec.slice(3) });
    if (/[RC]/.test(xy)) i++;
  }
  return entries;
}

export function isUnityRoot(root: string): boolean {
  const dir = (p: string): boolean => { try { return statSync(join(root, p)).isDirectory(); } catch { return false; } };
  return dir('Assets') && dir('ProjectSettings');
}

interface Facts { guidChanged: Set<string>; lockSources: Map<string, string> | null }

function parseFacts(guidOut: string | null, lockOut: string | null): Facts {
  let lockSources: Map<string, string> | null = null;
  try {
    const deps = (JSON.parse(lockOut ?? '') as { dependencies?: Record<string, { source?: unknown }> }).dependencies ?? {};
    lockSources = new Map(Object.entries(deps).map(([name, d]) => [name, String(d?.source ?? '')]));
  } catch { /* no readable lock: no package copy counts as regenerable */ }
  return { guidChanged: new Set(guidOut === null ? [] : guidOut.split('\0').filter(Boolean)), lockSources };
}

function isNoise(e: StatusEntry, unity: boolean, f: Facts, guidKnown: boolean): boolean {
  const parts = e.path.split('/');
  if (e.xy === UNTRACKED) {
    if (parts.slice(0, -1).some((d) => REGENERABLE_DIRS.has(d))) return true;
    if (!unity || !e.path.startsWith(PACKAGES_DIR) || parts.length < 3) return false;
    return RESOLVABLE_SOURCES.has(f.lockSources?.get(parts[1]) ?? '');
  }
  if (e.xy !== MODIFIED_UNSTAGED || !unity) return false;
  if (e.path === PACKAGES_LOCK) return true;
  return e.path.endsWith('.meta') && guidKnown && !f.guidChanged.has(e.path);
}

const wants = (entries: StatusEntry[], unity: boolean): { guid: boolean; lock: boolean } => ({
  guid: unity && entries.some((e) => e.xy === MODIFIED_UNSTAGED && e.path.endsWith('.meta')),
  lock: unity && entries.some((e) => e.xy === UNTRACKED && e.path.startsWith(PACKAGES_DIR))
});

function filter(root: string, entries: StatusEntry[], guidOut: string | null | undefined, lockOut: string | null | undefined): StatusEntry[] {
  const unity = isUnityRoot(root);
  const facts = parseFacts(guidOut ?? null, lockOut ?? null);
  return entries.filter((e) => !isNoise(e, unity, facts, guidOut !== null && guidOut !== undefined));
}

/** The changes in `root` that are work, not regenerable noise; null when git could not say. */
export function realChangesSync(root: string, git: (args: string[]) => string | null): StatusEntry[] | null {
  const out = git(STATUS_ARGS);
  if (out === null) return null;
  const entries = parseStatusZ(out);
  const need = wants(entries, isUnityRoot(root));
  return filter(root, entries, need.guid ? git(GUID_CHANGED_ARGS) : undefined, need.lock ? git(HEAD_LOCK_ARGS) : undefined);
}

export async function realChanges(root: string, git: (args: string[]) => Promise<string | null>): Promise<StatusEntry[] | null> {
  const out = await git(STATUS_ARGS);
  if (out === null) return null;
  const entries = parseStatusZ(out);
  const need = wants(entries, isUnityRoot(root));
  return filter(root, entries, need.guid ? await git(GUID_CHANGED_ARGS) : undefined, need.lock ? await git(HEAD_LOCK_ARGS) : undefined);
}

/** Names quoted in a refusal before the rest collapse into a count. */
const REPORT_MAX_NAMES = 5;

/** Names of changes for a refusal reason. */
export function describeChanges(changes: StatusEntry[]): string {
  const max = REPORT_MAX_NAMES;
  const shown = changes.slice(0, max).map((c) => JSON.stringify(c.path)).join(', ');
  return changes.length > max ? `${shown} and ${changes.length - max} more` : shown;
}
