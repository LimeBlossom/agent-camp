// The read-only promise of a hot file review card (card camp-weekly-hot-file-check): what its checkouts held when a
// session on it started, so finish_card counts only what changed since. The harness records it at the spawn and the
// worker's finish_card compares against it, both through the functions here.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { branchCarries } from './cardClone';
import { isMountLink } from './mountLinks';
import { cleanGitEnv } from './suiteNode';

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface CheckoutStart {
  head: string;
  /** Uncommitted path -> its status code and content hash. */
  dirty: Record<string, string>;
}
/** Checkout folder -> what it held when the card's session first found it. */
export type StartState = Record<string, CheckoutStart>;

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { env: cleanGitEnv(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER },
      (error, stdout) => resolve({ ok: !error, out: stdout ?? '' }));
  });
}

/** `git status --porcelain -z` rows (a rename counts as its new path), untracked mount links left out. */
export function porcelainRows(cwd: string, raw: string): Array<{ code: string; path: string }> {
  const parts = raw.split('\0').filter(Boolean);
  const rows: Array<{ code: string; path: string }> = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const path = parts[i].slice(3);
    if (!(code === '??' && isMountLink(cwd, path))) rows.push({ code, path });
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return rows;
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** The checkouts a card's session can change: its own folder when that is in the project repo, and every worktree
 *  on the card's branch. undefined: the repo could not be read. */
async function checkoutsOf(repo: string, cwd: string, cardId: string): Promise<string[] | undefined> {
  const commonDir = async (dir: string): Promise<string | undefined> => {
    const r = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return r.ok ? r.out.trim() : undefined;
  };
  const list = await git(repo, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return undefined;
  const found = new Set<string>(await commonDir(cwd) === await commonDir(repo) ? [real(cwd)] : []);
  let dir = '';
  for (const line of list.out.split('\n')) {
    if (line.startsWith('worktree ')) dir = line.slice('worktree '.length);
    else if (line.startsWith('branch refs/heads/') && branchCarries(line.slice('branch refs/heads/'.length), cardId)) found.add(real(dir));
  }
  return [...found];
}

async function contentOf(file: string): Promise<string> {
  try {
    const s = await lstat(file);
    if (s.isSymbolicLink()) return `link:${await readlink(file)}`;
    if (!s.isFile()) return 'folder';
    return createHash('sha1').update(await readFile(file)).digest('hex');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? 'unreadable';
  }
}

async function snapshot(cwd: string): Promise<CheckoutStart | undefined> {
  const head = await git(cwd, ['rev-parse', 'HEAD']);
  const status = await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!head.ok || !status.ok) return undefined;
  const dirty: Record<string, string> = {};
  for (const row of porcelainRows(cwd, status.out)) dirty[row.path] = `${row.code} ${await contentOf(join(cwd, row.path))}`;
  return { head: head.out.trim(), dirty };
}

/** Adds an entry for each checkout that has none. The first one stays, so a restarted session cannot take its own
 *  edits as the start. undefined: nothing was added. */
export async function recordStart(repo: string, cwd: string, cardId: string, prior: StartState | undefined): Promise<StartState | undefined> {
  const next: StartState = { ...prior };
  let added = false;
  for (const dir of await checkoutsOf(repo, cwd, cardId) ?? []) {
    if (next[dir]) continue;
    const found = await snapshot(dir);
    if (!found) continue;
    next[dir] = found;
    added = true;
  }
  return added ? next : undefined;
}

/** What the card's session changed since it started: new or altered uncommitted files, or commits of its own. A
 *  checkout with no entry appeared after the start, so all of it counts. A repo that cannot be read counts too. */
export async function changedSinceStart(repo: string, base: string, cwd: string, cardId: string, start: StartState): Promise<string | undefined> {
  const checkouts = await checkoutsOf(repo, cwd, cardId);
  if (!checkouts) return `${repo} could not be read`;
  for (const dir of checkouts) {
    const now = await snapshot(dir);
    if (!now) return `git status failed in ${dir}`;
    const was = start[dir];
    const changed = [...new Set([...Object.keys(now.dirty), ...Object.keys(was?.dirty ?? {})])].filter((f) => now.dirty[f] !== was?.dirty[f]);
    if (changed.length) return `uncommitted in ${dir}: ${changed.join(', ')}`;
    const made = await git(dir, ['rev-list', '--count', 'HEAD', `^${base}`, ...(was ? [`^${was.head}`] : [])]);
    if (!made.ok) return `${base} could not be compared in ${dir}`;
    if (made.out.trim() !== '0') return `${made.out.trim()} new commit(s) in ${dir}`;
  }
}
