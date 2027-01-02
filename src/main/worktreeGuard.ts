/**
 * The one place Camp removes or moves a git worktree. A folder of a live or starting session is refused, and every
 * removal and refusal is logged with path, card, holder and reason. Card camp-live-session-worktree-deleted: on
 * 2026-12-24 one agent's start recycled the folder another's start had made 29 s earlier.
 * test/worktree-guard-live-session.test.cjs fails on a remove or move spelled anywhere else.
 */

import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

/** A session that runs or is on its way: the folder it runs in (before it has a process, its registry cwd), and whether it is still starting. */
export interface SessionFolder { agentId: string; starting: boolean; cwd: string | null; card: string | null; /** Its process, when it has one of its own. */ pid?: number }

export interface SessionFolderSource {
  sessions(): SessionFolder[];
  /** The ids still starting; cheap, since folder recycling asks once per candidate. */
  starting(): readonly string[];
  /** The roots holding one scratch folder per agent. */
  scratchRoots(): string[];
  log(row: Record<string, unknown>): void;
}

let source: SessionFolderSource | null = null;

export function watchSessionFolders(next: SessionFolderSource | null): void { source = next; }

export function sessionStarting(agentId: string): boolean {
  return !!source?.starting().includes(agentId);
}

/** The folders `agentId`'s sessions run in; empty when none is known. */
export function sessionFolders(agentId: string): SessionFolder[] {
  return source?.sessions().filter((s) => s.agentId === agentId) ?? [];
}

/** realpath of the nearest existing ancestor, so a folder already gone still compares. */
function real(p: string): string {
  try { return realpathSync(p); } catch { return dirname(p) === p ? p : join(real(dirname(p)), basename(p)); }
}

/** The path from `dir` down to `p` ('' when equal), or null when `p` is not under it. */
function under(dir: string, p: string): string | null {
  const rel = relative(real(dir), real(p));
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep) ? null : rel;
}

/** The agent whose scratch folder holds `p`, if any. */
function scratchOwner(p: string): string | null {
  for (const root of source?.scratchRoots() ?? []) {
    const rel = under(root, p);
    if (rel) return rel.split(sep)[0];
  }
  return null;
}

export interface WorktreeChange {
  /** Why the worktree is being removed or moved; logged. */
  reason: string;
  /** --force, twice for a tree still locked by a killed add. */
  force?: 1 | 2;
  /** The agent whose own start or spawn is doing this: its folders are not protected from it. */
  by?: string;
  card?: string;
}

export type Guarded<T> = { refused: string; out?: undefined } | { refused?: undefined; out: T };

/** A session's folder is its working directory, and while it starts, everything in its scratch folder. */
function change<T>(op: 'remove' | 'move', path: string, to: string | undefined, o: WorktreeChange, args: string[], run: (args: string[]) => T): Guarded<T> {
  if (!source) return { out: run(args) };
  const log = source.log.bind(source);
  const owner = scratchOwner(path);
  const sessions = source.sessions();
  const held = sessions.find((s) => s.agentId !== o.by && ((!!s.cwd && under(path, s.cwd) !== null) || (s.starting && s.agentId === owner)));
  const row = {
    op, path, ...(to ? { to } : {}), reason: o.reason, ...(o.by ? { by: o.by } : {}),
    holder: held?.agentId ?? owner, card: o.card ?? held?.card ?? sessions.find((s) => s.agentId === owner)?.card ?? null
  };
  if (held) {
    const refused = `${path} belongs to ${held.agentId}, whose session is ${held.starting ? 'starting' : 'live'}`;
    log({ kind: 'worktree-refused', ...row, why: refused });
    return { refused };
  }
  const done = (): void => log({ kind: `worktree-${op}`, ...row, ok: !existsSync(path) });
  let out: T;
  try {
    out = run(args);
  } catch (e) {
    done();
    throw e;
  }
  if (typeof (out as { then?: unknown })?.then === 'function') return { out: Promise.resolve(out).finally(done) as T };
  done();
  return { out };
}

const flags = (o: WorktreeChange): string[] => Array<string>(o.force ?? 0).fill(o.force === 2 ? '-f' : '--force');

/** `git worktree remove`, run by the caller's own git runner unless the folder belongs to a session. */
export function removeWorktreeGuarded<T>(path: string, o: WorktreeChange, run: (args: string[]) => T): Guarded<T> {
  return change('remove', path, undefined, o, ['worktree', 'remove', ...flags(o), path], run);
}

/** `git worktree move`: the old path vanishes, so it is guarded as a removal is. */
export function moveWorktreeGuarded<T>(from: string, to: string, o: WorktreeChange, run: (args: string[]) => T): Guarded<T> {
  return change('move', from, to, o, ['worktree', 'move', from, to], run);
}
