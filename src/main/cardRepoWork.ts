import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { branchCarries, isContinuation } from './cardClone';
import { isMountLink } from './mountLinks';
import { claudeConfigDir } from './claudeConfigFence';
import { projectEntries } from './projects';

/** One branch of a card that still holds work: commits its repo's base lacks, or uncommitted files in its worktree. */
export interface CardRepoWork {
  repo: string;
  /** The repo's shared git dir, the same from every worktree of it. */
  gitDir: string;
  branch: string;
  head: string;
  /** The branch the work would merge into. */
  base: string;
  /** The projects.json entry that names the repo, when one does. */
  project?: string;
  /** It has commits the base does not. */
  ahead: boolean;
  /** Where it is checked out, when it is. */
  worktree?: string;
  dirty: string[];
}

type Git = (cwd: string, args: string[]) => { ok: boolean; out: string };

const CLAUDE_CONFIG_BASE = 'main';
const STATUS_TIMEOUT_MS = 60_000;
const STATUS_MAX_BUFFER = 256 * 1024 * 1024;

/** Porcelain rows as repo-relative paths (a rename counts as its new path). */
export function dirtyPaths(cwd: string): string[] | undefined {
  const r = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd, encoding: 'utf8', timeout: STATUS_TIMEOUT_MS, maxBuffer: STATUS_MAX_BUFFER });
  if (r.status !== 0) return undefined;
  const parts = r.stdout.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const row = parts[i];
    if (!(row.startsWith('?? ') && isMountLink(cwd, row.slice(3)))) files.push(row.slice(3));
    if (row[0] === 'R' || row[0] === 'C') i++;
  }
  return files;
}

/** The usual trunks a card branch forks from, in the order they are tried. */
export const TRUNK_REFS = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'];

/** The git dir every worktree of the repo at `dir` shares, so two folders of one repo compare equal; undefined when it is no repo. */
export function gitDirOf(dir: string, git: Git): string | undefined {
  if (!existsSync(dir)) return undefined;
  const found = git(dir, ['rev-parse', '--git-common-dir']);
  return found.ok ? realpathSync(resolve(dir, found.out)) : undefined;
}

/** Whether `dir` is in the live ~/.claude repo, which no branch merge may move: finish_card's claudeChange is the one way in. */
export function claudeMergeRefusal(dir: string): string | undefined {
  const git: Git = (cwd, args) => { const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }); return { ok: r.status === 0, out: (r.stdout ?? '').trim() }; };
  const live = gitDirOf(claudeConfigDir(), git);
  return live && gitDirOf(dir, git) === live ? 'no branch merges into ~/.claude (the claude-config repo): the worker sends the files with finish_card claudeChange, and Camp applies what Lime approves' : undefined;
}

/** The repos a card's commits may sit in, by git dir: every projects.json repo, the claude-config repo and the caller's
 *  own folders (the vault is one). The first naming of a repo wins, so a projects.json base is kept. */
function knownRepos(hiveRoot: string, agentDirs: readonly string[], git: Git): Map<string, { repo: string; base?: string; project?: string }> {
  const repos = new Map<string, { repo: string; base?: string; project?: string }>();
  const add = (repo: string, base?: string, project?: string): void => {
    const gitDir = gitDirOf(repo, git);
    if (gitDir && !repos.has(gitDir)) repos.set(gitDir, { repo, ...(base ? { base } : {}), ...(project ? { project } : {}) });
  };
  for (const e of projectEntries(hiveRoot)) if (e.repo) add(e.repo, e.base, e.name);
  add(claudeConfigDir(), CLAUDE_CONFIG_BASE);
  for (const dir of agentDirs) add(dir);
  return repos;
}

/** Where each branch of `repo` is checked out, and the branch its main worktree (listed first) is on. A bare repo or a
 *  detached main checkout is on none. */
function checkouts(repo: string, git: Git): { at: Map<string, string>; mainBranch?: string } {
  const at = new Map<string, string>();
  let dir = '';
  let listed = 0;
  let mainBranch: string | undefined;
  for (const line of git(repo, ['worktree', 'list', '--porcelain']).out.split('\n')) {
    if (line.startsWith('worktree ')) { dir = line.slice('worktree '.length); listed++; }
    else if (line.startsWith('branch refs/heads/')) {
      const branch = line.slice('branch refs/heads/'.length);
      at.set(branch, dir);
      if (listed === 1) mainBranch = branch;
    }
  }
  return { at, mainBranch };
}

/** The base of a repo that names none: the first usual trunk it has, else the branch its main checkout is on, unless
 *  that is one of the card's own: a branch compared with itself would read as landed. */
function trunkOf(branches: ReadonlySet<string>, cardBranches: ReadonlySet<string>, mainBranch: string | undefined): string | undefined {
  const usual = TRUNK_REFS.map((ref) => ref.slice('refs/heads/'.length)).find((b) => branches.has(b));
  return usual ?? (mainBranch && !cardBranches.has(mainBranch) ? mainBranch : undefined);
}

/** The card's branches (its id is a path segment) in every known repo that still hold work. A branch whose commits are
 *  all on the base and whose worktree is clean holds none. A folder that is missing or not a repo is skipped; a repo
 *  whose branches cannot be read throws, so an unreadable repo never reads as "no work". */
export function cardRepoWork(hiveRoot: string, cardId: string, agentDirs: readonly string[], git: Git, dirtyPaths: (cwd: string) => string[] | undefined): CardRepoWork[] {
  const work: CardRepoWork[] = [];
  for (const [gitDir, { repo, base: named, project }] of knownRepos(hiveRoot, agentDirs, git)) {
    const refs = git(repo, ['for-each-ref', 'refs/heads', '--format=%(objectname) %(refname)']);
    if (!refs.ok) throw new Error(`cannot read the branches of ${repo}, so work on ${cardId} there cannot be ruled out: ${refs.out}. Nothing was committed or sent.`);
    const all = refs.out.split('\n').flatMap((line) => {
      const m = /^([0-9a-f]+) refs\/heads\/(.+)$/.exec(line.trim());
      return m ? [{ head: m[1], branch: m[2] }] : [];
    });
    const mine = all.filter(({ branch }) => branchCarries(branch, cardId) || isContinuation(branch.split('/').pop() ?? '', cardId));
    if (!mine.length) continue;
    const { at, mainBranch } = checkouts(repo, git);
    const base = named ?? trunkOf(new Set(all.map((r) => r.branch)), new Set(mine.map((r) => r.branch)), mainBranch);
    for (const { head, branch } of mine) {
      // No base, or a failed ancestry check, counts as unmerged.
      const ahead = !base || !git(repo, ['merge-base', '--is-ancestor', head, `refs/heads/${base}`]).ok;
      const worktree = at.get(branch);
      const dirty = worktree && existsSync(worktree) ? dirtyPaths(worktree) ?? ['(git status failed)'] : [];
      if (ahead || dirty.length) work.push({ repo, gitDir, branch, head, base: base ?? 'a base Camp cannot tell', ahead, ...(project ? { project } : {}), ...(worktree ? { worktree } : {}), dirty });
    }
  }
  return work;
}
