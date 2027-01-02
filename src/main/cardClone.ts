import { spawn } from './childProcess';
import { createHash, type Hash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { LowDiskHold } from './lowDiskGuard';
import { removeTreeSync } from './removeTree';
import { campTempDir } from './campTempDir';
import { ensureSubmodules, submoduleVerdict, type SubmoduleReport } from './worktreeSubmodules';
import { resolveProjectInWorkspace } from './unityBroker';
import { unquotePath, withoutMountLinks } from './mountLinks';
import { seedVendorDirs, vendorDirsForRepo } from './vendorDirs';
import { PARK_COMMIT_SUBJECT, isParkCommitSubject } from '../shared/parkCommit';
import { clearOrphanLocks, type LockEvent, type LockOptions } from './worktreeLocks';
import { agentRescueBranch, branchesButBackups, cardRescueBranch } from './backupBranches';
import { moveWorktreeGuarded, removeWorktreeGuarded } from './worktreeGuard';


/** Output cap per stream; past it the run is killed and fails, as execFile's maxBuffer did. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** After git exits, how long a hook still holding the pipes open may keep them before they are cut. */
const PIPE_GRACE_MS = 2_000;

/** execFile with the child leading its own process group, so a timeout kills git's hooks too.
 *  The group kill (process.kill(-pid)) is POSIX-only; on Windows it falls back to killing git. */
function runGroup(cmd: string, args: string[], o: { cwd: string; timeout: number; env: NodeJS.ProcessEnv; maxBytes: number }): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const errs: Buffer[] = [];
    let size = 0;
    let killed = false;
    let over = false;
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const killGroup = (): void => { try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    // Decoded once over the whole buffer, so a multi-byte character split across chunks stays whole.
    const text = (parts: Buffer[]): string => Buffer.concat(parts).toString('utf8');
    const finish = (code: number | null, signal: NodeJS.Signals | null, truncated = false): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      const stdout = text(out);
      const stderr = text(errs);
      if (code === 0 && !killed && !over) { resolve({ stdout, stderr, truncated }); return; }
      const message = over ? `git ${args[0]} output over ${o.maxBytes} bytes` : `git ${args[0]} exited ${code ?? signal}`;
      reject(Object.assign(new Error(message), { stderr, killed: killed || over, signal }));
    };
    const take = (into: 'out' | 'err') => (d: Buffer): void => {
      size += d.length;
      if (size > o.maxBytes) { over = true; killGroup(); return; }
      (into === 'out' ? out : errs).push(d);
    };
    child.stdout.on('data', take('out'));
    child.stderr.on('data', take('err'));
    const timer = setTimeout(() => { killed = true; killGroup(); }, o.timeout);
    child.on('error', (e) => { done = true; clearTimeout(timer); reject(Object.assign(e, { stderr: text(errs) })); });
    // 'close' fires once the pipes are drained, so the output is whole. A hook that outlives git
    // can hold them open, so 'exit' starts a grace timer that cuts them and settles on what arrived.
    child.on('close', finish);
    child.on('exit', (code, signal) => { grace = setTimeout(() => finish(code, signal, true), PIPE_GRACE_MS); });
  });
}
/** A GravityTactics checkout takes tens of seconds; past this the spawn is refused. */
const CLONE_TIMEOUT_MS = 300_000;
/** A fetch of the base's upstream; past this the card starts off the local base. */
const FETCH_TIMEOUT_MS = 60_000;

/** A spawn the harness refuses because the card has no usable project or checkout. */
export class CardContextError extends Error {}

/** git's refusals to switch because of the files in the worktree (run with LC_ALL=C). */
const FILES_BLOCK_SWITCH = /would be (overwritten|removed) by checkout|would lose untracked files/;

/** A git run: `out` on success, git's own stderr (verbatim, trimmed) on failure. Only the exit
 *  code decides: a warning on stderr (an ambiguous ref name) is not a failure. */
export async function gitRun(cwd: string, args: string[], timeout = CLONE_TIMEOUT_MS, maxBytes = MAX_OUTPUT_BYTES): Promise<{ out: string; err: string; truncated?: boolean } | { out: null; err: string; killed?: boolean }> {
  // A missing cwd makes spawn report ENOENT for the git binary; say which directory is gone.
  if (!existsSync(cwd)) return { out: null, err: `directory ${cwd} does not exist` };
  try {
    // LC_ALL=C keeps git's stderr in English, so TRANSIENT_ADD_FAILURE reads it in any locale.
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    delete env.LANGUAGE;
    const { stdout, stderr, truncated } = await runGroup('git', args, { cwd, timeout, env, maxBytes });
    // truncated: a hook held the pipes past the grace timer, so the output may be cut short.
    return { out: stdout.trim(), err: stderr.trim(), ...(truncated ? { truncated } : {}) };
  } catch (e) {
    const x = e as { stderr?: unknown; message?: string; killed?: boolean; signal?: string | null };
    const err = String(x.stderr ?? '').trim() || x.message || 'git failed';
    // Killed (the timeout, or a signal): its stderr is empty or cut off, and the cause may pass.
    return x.killed || x.signal ? { out: null, err, killed: true } : { out: null, err };
  }
}

async function git(cwd: string, args: string[], timeout = CLONE_TIMEOUT_MS): Promise<string | null> {
  const r = await gitRun(cwd, args, timeout);
  // Callers parse this text, so a cut-short success counts as a failure.
  return 'truncated' in r && r.truncated ? null : r.out;
}

/** A local branch by its full ref name: a short `lime/local` is ambiguous in a repo with a remote
 *  named `lime`, and git refuses an ambiguous name as a start point. */
const headRef = (branch: string): string => `refs/heads/${branch}`;
/** The text of a refusal that ends in a git failure, with git's stderr appended as it was. */
const withGit = (message: string, err: string): string => err ? `${message}: ${err}` : message;

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
/** `real` for a path that may not exist yet: its nearest existing parent is resolved, so a symlinked
 *  parent does not hide that two spellings name one place. */
export const realLoose = (p: string): string => { try { return realpathSync(p); } catch { const up = dirname(p); return up === p ? p : `${realLoose(up).replace(/[\\/]$/, '')}${sep}${basename(p)}`; } };
export const inside = (p: string, root: string): boolean => { const r = real(root); const q = real(p); return q === r || q.startsWith(r + sep); };

async function commonDir(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!top || real(top) !== real(dir)) return null;
  const c = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return c ? real(c) : null;
}

/** HEAD resolves and status runs: false for a checkout a killed `worktree add` left half made. */
async function healthy(dir: string): Promise<boolean> {
  return await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null
    && await git(dir, ['status', '--porcelain']) !== null;
}

/** A porcelain row's path (a rename's new name). gitRun trims the output, so the first row may have lost the
 *  space of an empty index column. */
const rowPath = (row: string): string => unquotePath(/^\s*\S+\s+(.*)$/.exec(row)?.[1]?.split(' -> ').pop() ?? '');
/** The Unity editor rewrites its per-user state (UserSettings/) on every run, tracked or not: never card work. */
const EDITOR_DIR = 'UserSettings';
const isUnityTree = (dir: string): boolean => existsSync(join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
const isEditorFile = (dir: string, p: string): boolean => p.startsWith(`${EDITOR_DIR}/`) && isUnityTree(dir);
/** The porcelain rows that are somebody's uncommitted work: no mount links, no editor state. */
export const cardRows = (dir: string, rows: string[]): string[] => withoutMountLinks(dir, rows).filter((r) => !isEditorFile(dir, rowPath(r)));
const literal = (p: string): string => `:(literal)${p}`;

async function statusRows(dir: string): Promise<string[]> {
  const s = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return (s ?? '').split('\n').map((l) => l.trimEnd()).filter(Boolean);
}

/** Untracked files count: a new file is a card's uncommitted work as much as an edit is. */
export async function dirtyCount(dir: string): Promise<number> {
  return cardRows(dir, await statusRows(dir)).length;
}

/** The checked-out commit of a worktree; a dirty-worktree wait lifts when it moves. */
export async function headOf(dir: string): Promise<string | undefined> {
  return (await git(dir, ['rev-parse', 'HEAD']))?.trim() || undefined;
}

export async function dirtyFiles(dir: string): Promise<string[]> {
  return cardRows(dir, await statusRows(dir)).slice(0, 20);
}

async function hashPath(h: Hash, full: string): Promise<void> {
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink()) h.update(readlinkSync(full));
    else if (st.isDirectory()) h.update(`${await headOf(full)}${await dirtyHash(full)}`); // a submodule
    else for await (const part of createReadStream(full)) h.update(part as Buffer);
  } catch { h.update('gone'); }
}

/** A digest of everything uncommitted in a worktree, contents included: a keep or a discard covers exactly the
 *  files it was answered about. */
export async function dirtyHash(dir: string): Promise<string> {
  const h = createHash('sha256');
  h.update(cardRows(dir, await statusRows(dir)).join('\n'));
  h.update(await git(dir, ['diff', '--cached', '--no-prefix', '--raw', '--no-abbrev', '-z']) ?? '');
  const lists = await Promise.all([git(dir, ['diff', 'HEAD', '--name-only', '--no-renames', '-z']), git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])]);
  const paths = [...new Set(lists.flatMap((s) => (s ?? '').split('\0').filter(Boolean)))]
    .filter((p) => !isEditorFile(dir, p) && withoutMountLinks(dir, [`?? ${p}`]).length > 0).sort();
  for (const p of paths) {
    h.update(`\0${p}\0`);
    await hashPath(h, join(dir, p));
  }
  return h.digest('hex');
}

/** A worktree the Boss answered `keep` for, as it was then. */
export interface KeptWorktree { path: string; head: string; hash: string }

/** Whether a worktree still is what a keep was answered about: a new commit or any edit ends the keep. */
export async function isKept(kept: readonly KeptWorktree[] | undefined, path: string): Promise<boolean> {
  const k = kept?.find((x) => realLoose(x.path) === realLoose(path));
  return !!k && existsSync(path) && await headOf(path) === k.head && await dirtyHash(path) === k.hash;
}

const branchPrefix = (agentName: string): string => agentName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
/** `name/card` as a branch name. */
export const cloneBranch = (agentName: string, cardId: string): string =>
  `${branchPrefix(agentName)}/${cardId.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
/** Whether a branch is a card's: the card id is one of its path segments. */
export const branchCarries = (branch: string, cardId: string): boolean => branch.split('/').includes(cardId);
/** Whether a branch is the card's own when bounding its commits: a segment is the card id, or the id plus a suffix
 *  (a spare, a later round) in which no dash-bounded prefix is a longer card's id. */
export function cardOwnsBranch(cardId: string, isCard: (id: string) => boolean): (branch: string) => boolean {
  const suffixed = (segment: string): boolean => {
    if (!segment.startsWith(`${cardId}-`)) return false;
    for (let end = segment.length; end > cardId.length; end = segment.lastIndexOf('-', end - 1)) {
      if (isCard(segment.slice(0, end))) return false;
    }
    return true;
  };
  return (branch) => branch.split('/').some((s) => s === cardId || suffixed(s));
}
/** `<card>-c2` / `<card>-r2`: a later round of the card. Any other suffix may be a longer card id. */
export const isContinuation = (segment: string, cardId: string): boolean =>
  segment.startsWith(`${cardId}-`) && /^[cr]\d+$/.test(segment.slice(cardId.length + 1));
/** Whether a live holder's branch may be its own card's: the card id as a segment, any
 *  `<card>-...` last segment, or the card's tests branch. Errs toward keeping the holder. */
const holdersBranch = (branch: string, h: { card: string; testsBranch?: string }): boolean =>
  branchCarries(branch, h.card) || (branch.split('/').pop() ?? '').startsWith(`${h.card}-`) || branch === h.testsBranch;
/** A card's worktree of a repo, `<Repo>-<card number>` (card 2180): whoever holds the card works in
 *  that folder, and a new card takes over a finished one before a worktree is added, so the Unity
 *  Library stays warm (Lime 2026-11-29). The number is the part after `task-<stamp>-`, else the id. */
export const cloneFolder = (repo: string, cardId: string): string =>
  `${basename(repo)}-${cardNumber(cardId)}`.replace(/[^A-Za-z0-9._-]+/g, '-');
export const cardNumber = (cardId: string): string => CARD_STAMP.exec(cardId)?.[1] ?? cardId;
/** `task-<14-digit stamp>-<n>`: the stamp is dropped from the folder name. */
const CARD_STAMP = /^task-\d{14}-([A-Za-z0-9]+)$/;

/** What a card says in words, where it may name its branch. */
export const cardText = (card: { brief?: unknown; notes?: unknown; result?: unknown }): string =>
  [card.brief, card.notes, card.result].map((v) => (typeof v === 'string' ? v : '')).join('\n');

/** Which of `branches` name the card: the id as a path segment, or a `-c2`/`-r2` round of it that
 *  `text` names (`<card>-<word>` is another card's id, never a continuation), on `agentName`'s own
 *  prefix when one is given. A card start and finish_card both read branch names through this. */
export function namedCardBranches(branches: Iterable<string>, cardId: string, text: string, agentName?: string): Set<string> {
  const own = agentName ? `${branchPrefix(agentName)}/` : '';
  const inText = new Set([...text.matchAll(/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g)].map((m) => m[0].replace(/[.,;:]+$/, '')));
  return new Set([...branches].filter((b) => branchCarries(b, cardId)
    || (inText.has(b) && b.startsWith(own) && isContinuation(b.split('/').pop()!, cardId))));
}

/** Whether a checked-out branch is one a start of this card can pick (cardBranch): the card id as a path
 *  segment, a `-c2`/`-r2` round of it, or testsReady.branch by any name. Never the base. A holder on any of
 *  these has to be parked, or the start that picks it is refused on every claim. */
export const isCardCheckout = (branch: string, o: { cardId: string; base?: string; testsBranch?: string }): boolean =>
  branch !== o.base && (branch === o.testsBranch?.trim() || branchCarries(branch, o.cardId) || isContinuation(branch.split('/').pop()!, o.cardId));

export interface BranchRequest {
  repo: string;
  agentName: string;
  cardId: string;
  base?: string;
  /** testsReady.branch: the tests-first handoff branch. */
  testsBranch?: string;
  /** The card's brief, notes and result: a branch named there counts when the card id is one of
   *  its path segments. */
  text?: string;
  /** The agent's scratch folder. */
  own: string;
  /** Every agents' scratch root. */
  scratchRoots: string[];
}

/** Whether a checkout is this agent's: in its scratch folder, or in its folder under another scratch root. */
const isOwnCheckout = (path: string, own: string, scratchRoots: readonly string[]): boolean =>
  inside(path, own) || scratchRoots.some((r) => inside(path, r) && holderOf(r, path) === basename(own));

/** Branches of the card (testsReady.branch too) checked out in the agent's own worktrees with
 *  uncommitted files. The dirty checkout is the proof of whose work it is, so a branch under another
 *  worker's name counts, as does a later round the card text does not name. */
async function ownDirtyBranches(o: BranchRequest): Promise<string[]> {
  const list = await git(o.repo, ['worktree', 'list', '--porcelain']) ?? '';
  const out: string[] = [];
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!path || !branch || !existsSync(path) || !isCardCheckout(branch, o)) continue;
    if (isOwnCheckout(path, o.own, o.scratchRoots) && await dirtyCount(path) > 0) out.push(branch);
  }
  return out;
}

const isAncestor = async (repo: string, a: string, b: string): Promise<boolean> =>
  await git(repo, ['merge-base', '--is-ancestor', a, b]) !== null;

/** A branch's newest commit that is not a park commit, with the author date of the newest park above it (0 for
 *  none): parking a holder's files must not move which branch the card's work is on. */
async function realTip(repo: string, branch: string): Promise<{ sha: string; when: number; parkAt: number } | null> {
  const out = await git(repo, ['log', '-n', '50', '--format=%H%x09%ct%x09%at%x09%s', headRef(branch), '--']);
  let parkAt = 0;
  for (const line of (out ?? '').split('\n').filter(Boolean)) {
    const [sha, ct, at, ...subject] = line.split('\t');
    if (!isParkCommitSubject(subject.join('\t'))) return { sha, when: Number(ct), parkAt };
    parkAt ||= Number(at);
  }
  return null;
}

/** Whether every commit of local branch `a` is on local branch `b`. */
export const branchContains = async (repo: string, b: string, a: string): Promise<boolean> =>
  await git(repo, ['merge-base', '--is-ancestor', headRef(a), headRef(b)]) !== null;

/** The card's other local branches with commits that are on neither `branch` (the one the card
 *  starts on) nor the base: work the worker cannot see from its own branch. */
export async function otherCardBranches(o: BranchRequest, branch: string): Promise<string[]> {
  const refs = await git(o.repo, ['for-each-ref', 'refs/heads', '--format=%(refname)']) ?? '';
  const locals = new Set(refs.split('\n').map((l) => l.trim().replace(/^refs\/heads\//, '')).filter(Boolean));
  const named = namedCardBranches(locals, o.cardId, o.text ?? '');
  const tests = o.testsBranch?.trim();
  if (tests) named.add(tests);
  const out: string[] = [];
  for (const b of named) {
    if (b === branch || b === o.base || !locals.has(b)) continue;
    if (await branchContains(o.repo, branch, b) || (o.base && await branchContains(o.repo, o.base, b))) continue;
    out.push(b);
  }
  return out;
}

/** The start line naming the card's branches whose commits the worker's branch lacks; '' when there are none. */
export const otherBranchesLine = (branches: readonly string[] | undefined): string =>
  branches?.length ? `OTHER BRANCHES OF THIS CARD: ${branches.join(', ')} (commits your branch does not have). Read them before you redo or hand off work, and merge what the card needs after committing your own files.` : '';

/** The branch a card's work is on: of testsReady.branch, and every local branch not yet merged
 *  into the base that has the card id as a path segment (named in the card's text or not). Each is
 *  compared by its real tip (park commits aside): one with work outside the base beats one with only
 *  parked files; among those, the one built on the others, else the newest commit, else the newest park. A card branch the agent's own worktree holds
 *  with uncommitted files, merged or without commits too, comes before every other branch, testsReady's
 *  included: starting on another would take the files out of its folder; otherCardBranches reports the
 *  commits that leaves behind. The `<name>/<card>` convention when none exists yet. Throws CardContextError
 *  when testsReady names a branch the repo does not have. */
export async function cardBranch(o: BranchRequest): Promise<string> {
  const refs = await git(o.repo, ['for-each-ref', 'refs/heads', '--format=%(refname)']) ?? '';
  const when = new Set(refs.split('\n').map((l) => l.trim().replace(/^refs\/heads\//, '')).filter(Boolean));
  const tests = o.testsBranch?.trim();
  if (tests && !when.has(tests)) throw new CardContextError(`testsReady.branch ${tests} is not a local branch of ${o.repo}`);
  const held = (await ownDirtyBranches(o)).filter((b) => when.has(b));
  const wanted = new Set<string>(held.length ? held : tests ? [tests] : []);
  for (const b of held.length ? [] : namedCardBranches(when, o.cardId, o.text ?? '', o.agentName)) {
    if (b === o.base) continue;
    if (o.base && await branchContains(o.repo, o.base, b)) continue;
    wanted.add(b);
  }
  const tips: { b: string; sha: string; when: number; parkAt: number; work: boolean }[] = [];
  for (const b of wanted) {
    const tip = await realTip(o.repo, b);
    if (tip) tips.push({ b, ...tip, work: !o.base || !await isAncestor(o.repo, tip.sha, headRef(o.base)) });
  }
  const worked = tips.filter((t) => t.work);
  const top: typeof tips = [];
  // A branch built on another is the newer work whatever the clock says.
  for (const t of worked) {
    let under = false;
    for (const u of worked) under ||= u.sha !== t.sha && await isAncestor(o.repo, t.sha, u.sha);
    if (!under) top.push(t);
  }
  // Stable: a full tie keeps the order above (testsReady first, then by name).
  const ranked = worked.length ? top.sort((a, b) => b.when - a.when || b.parkAt - a.parkAt) : tips.sort((a, b) => b.parkAt - a.parkAt);
  return ranked[0]?.b ?? cloneBranch(o.agentName, o.cardId);
}

/** A live agent or sub-worker as a branch holder. */
export interface LiveHolder {
  /** The card it is on now. */
  card: string | null;
  /** Between turns (no open turn): a checkout may be switched only under a session at rest. */
  atRest: boolean;
  /** Whether atRest was read from a real at-rest source; unknown counts as mid-turn. */
  atRestKnown?: boolean;
  /** That card's testsReady.branch. */
  testsBranch?: string;
  /** What its running session is on, which the ledger need not say: the card it started on, that card's
   *  testsReady.branch, and the folders it runs in. Unset when any of it is not known. */
  session?: { card: string; testsBranch?: string; cwds: string[] };
}

/** What Camp knows about a holder and one of its worktrees; cardClone.holderUse decides from it. */
export interface HolderState {
  path: string;
  live: LiveHolder | null;
  /** Unity runs queued or running there. */
  queuedUnity: number;
  /** Other jobs queued or running there (jobRunner.jobsIn). */
  queuedJobs?: number;
  /** Whether a process has its cwd or an open file there; read only when nothing cheaper decides. */
  folderOpen?: () => HolderUse;
}
export type HolderUse = 'free' | 'using' | 'unknown';

export interface CloneRequest {
  /** Why a new Unity checkout must wait for free space now, or null. */
  lowDisk?: () => LowDiskHold | null;
  repo: string;
  /** The card the clone is for. */
  cardId: string;
  base?: string;
  /** The agent's scratch folder; its worktree sits inside. */
  own: string;
  /** Every agents' scratch root: a checkout under one, outside `own`, is released to this agent
   *  when clean and idle. A checkout outside all of them is never touched. */
  scratchRoots: string[];
  /** A live agent or sub-worker (by id); null when it has no live session. A live holder is
   *  released only when it is at rest and its card is not this branch's. */
  liveHolder?: (agentId: string) => LiveHolder | null;
  /** The card's worktree of this repo (cloneFolder). */
  dir: string;
  branch: string;
  /** How long `git worktree add` may run before it is killed; CLONE_TIMEOUT_MS when unset. */
  addTimeoutMs?: number;
  /** Unity broker runs (queued or running) for an agent, by agent id. A checkout whose agent has
   *  any is never switched to another card's branch: its requests run in that worktree. */
  queuedUnityRuns?: (agentId: string, worktree: string) => number;
  /** Other jobs (queued or running) of an agent in a worktree of its, by agent id. */
  queuedJobs?: (agentId: string, worktree: string) => number;
  /** Whether a process uses an agent's worktree. Unset counts as not known. */
  folderOpen?: (agentId: string, worktree: string) => HolderUse;
  /** Worktrees the Boss answered `keep` for on this card (cardPark.applyAnswer). */
  kept?: KeptWorktree[];
  /** A keep or discard recorded before any question was asked: it is about the worker's own folder. */
  answer?: 'keep' | 'discard';
  /** testsReady.branch: a holder on it holds the card's work whatever it is called. */
  testsBranch?: string;
  /** Told of each git lock found in a worktree the start writes: cleared as orphaned, or left to a live process. */
  onLock?: (e: LockEvent) => void;
  /** The process table a lock's holder is looked for in (LockOptions.procs). */
  procs?: LockOptions['procs'];
  /** Gitignored vendor folders of the repo (projects.json) seeded into the worktree from the main checkout. */
  vendorDirs?: string[];
  /** Test seam: awaited after a killed add's rollback, just before the check for a dir that a
   *  hook outliving the kill rebuilt. Production leaves it unset. */
  afterKilledRollback?: () => Promise<void>;
}

/** Unity requests an agent has queued or running whose project lies in `worktree`: the `.json` files in
 *  its unity-requests folder and in that folder's `.running` claim folder. A relative project resolves
 *  against the worktree (the agent's cwd). A request that cannot be read or placed counts for every
 *  worktree, so a switch is never allowed under a run that might be in it. Finished (`.done`,
 *  `.failed`) requests and non-`.json` files are not counted. */
/** The clone request hive.ts passes: the card's repo, folders and holders, with the queued-run count read from
 *  the agents' folders under the hive root. */
export function cardCloneRequest(p: {
  hiveRoot: string; repo: string; base?: string; own: string; dir: string; branch: string; cardId: string;
  scratchRoots: string[]; liveHolder?: (agentId: string) => LiveHolder | null;
  kept?: KeptWorktree[]; answer?: CloneRequest['answer']; testsBranch?: string; lowDisk?: CloneRequest['lowDisk'];
  onLock?: (e: LockEvent) => void; procs?: CloneRequest['procs']; queuedJobs?: CloneRequest['queuedJobs']; folderOpen?: CloneRequest['folderOpen'];
}): CloneRequest {
  const { hiveRoot, ...rest } = p;
  const vendorDirs = vendorDirsForRepo(hiveRoot, p.repo);
  return { ...rest, queuedUnityRuns: queuedRunsFor(hiveRoot), ...(vendorDirs ? { vendorDirs } : {}) };
}

/** Says whether a submodule warning should be logged: once per key and message, again when the message
 *  changes or after it cleared, never when there is none. */
export function warnOnce(): (key: string, warnings: readonly string[]) => boolean {
  const seen = new Map<string, string>();
  return (key, warnings) => {
    if (!warnings.length) { seen.delete(key); return false; }
    const sig = warnings.join('\n');
    if (seen.get(key) === sig) return false;
    seen.set(key, sig);
    return true;
  };
}

/** The queued-run count hive.ts gives a card clone: the agent's folder under the hive root. */
export function queuedRunsFor(hiveRoot: string): (agentId: string, worktree: string) => number {
  return (agentId, worktree) => unityQueuedRuns(join(hiveRoot, 'agents', agentId), worktree);
}

export function unityQueuedRuns(agentDir: string, worktree: string): number {
  const root = realLoose(worktree);
  const placed = (file: string): boolean => {
    let project: unknown;
    try { project = (JSON.parse(readFileSync(file, 'utf8')) as { project?: unknown }).project; } catch { return true; }
    // The broker's own rule (~, relative to the worktree as the agent's cwd, symlinks, ..). A request it
    // would reject never runs, so it blocks nothing.
    return resolveProjectInWorkspace(project, root, []).ok;
  };
  const count = (dir: string): number => {
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return 0; }
    return files.filter((f) => placed(join(dir, f))).length;
  };
  const queue = join(agentDir, 'unity-requests');
  return count(queue) + count(join(queue, '.running'));
}

/** Sub-workers' worktrees sit at `<scratch>/worktrees/<workerId>` (worktreeRoot.ts), agents' at
 *  `<scratch>/<agentId>/...`. */
const WORKER_TREES = 'worktrees';
/** Whether a holder's worktree on `branch` is in use, so nothing may touch it: a Unity run or job is queued or running
 *  there, or the holder is live on this card or on one that holds the branch, or its turn or a process is in the folder.
 *  A turn Camp cannot place is 'unknown'. Only 'free' lets a start park, detach or move the worktree. */
export function holderUse(s: HolderState, branch: string, cardId: string): HolderUse {
  if (s.queuedUnity > 0 || (s.queuedJobs ?? 0) > 0) return 'using';
  if (!s.live) return 'free';
  const { card, atRest, atRestKnown, testsBranch, session } = s.live;
  const wants = (c: { card: string; testsBranch?: string }): boolean => c.card === cardId || holdersBranch(branch, c);
  if (card && wants({ card, testsBranch })) return 'using';
  if (atRest) return 'free';
  if (session && (wants(session) || session.cwds.some((d) => inside(d, s.path)))) return 'using';
  if (!atRestKnown || !session) return 'unknown';
  return s.folderOpen?.() ?? 'unknown';
}

/** The facts holderUse reads, as they are now. */
export const holderState = (o: Pick<CloneRequest, 'liveHolder' | 'queuedUnityRuns' | 'queuedJobs' | 'folderOpen'>, holder: string, path: string): HolderState => ({
  path, live: o.liveHolder?.(holder) ?? null, queuedUnity: o.queuedUnityRuns?.(holder, path) ?? 0, queuedJobs: o.queuedJobs?.(holder, path) ?? 0,
  folderOpen: () => o.folderOpen?.(holder, path) ?? 'unknown'
});

/** The facts for a claimant's start: none of its own sessions is in the way of it, so its own folder is held only by
 *  the runs and jobs there. The refusal and the wait it leaves must both ask with these, or the wait never ends. */
export const factsForClaimant = <T extends Pick<CloneRequest, 'liveHolder'>>(o: T, holder: string, claimant: string | undefined): T =>
  holder === claimant ? { ...o, liveHolder: undefined } : o;

/** Why a start cannot have a worktree holderUse did not call free. */
export function inUseWhy(s: HolderState, h: { holder: string; branch: string }, claimant: string): string {
  const at = `branch ${h.branch} is checked out at ${s.path} by ${h.holder}, which`;
  if (s.queuedUnity > 0) return `${at} has ${s.queuedUnity} Unity runs queued or running there; they must finish before ${claimant} can take the card`;
  if (s.queuedJobs) return `${at} has ${s.queuedJobs} jobs queued or running there; they must finish before ${claimant} can take the card`;
  if (s.live && !s.live.atRest) return `${at} is mid-turn in a live session; it must reach the end of its turn before ${claimant} can take the card`;
  return `${at} has a live session on card ${s.live?.card}; it must finish before ${claimant} can take the card`;
}

/** Takes the branch off a holder's worktree, which keeps its commit, index and files. The one detach of a holder: it
 *  reads the facts again with nothing awaited before git runs, since a turn can enter the folder while files are parked. */
export async function releaseFolder(o: Omit<CloneRequest, 'branch'>, t: { holder: string; path: string; branch: string }): Promise<'freed' | 'failed' | { busy: HolderState }> {
  const state = holderState(o, t.holder, t.path);
  if (holderUse(state, t.branch, o.cardId) !== 'free') return { busy: state };
  return await git(t.path, ['switch', '--detach']) === null ? 'failed' : 'freed';
}

/** Whether a branch-held wait is over: the worktree is gone or off the branch, or its holder no longer uses it. */
export function branchHeldWaitEnds(s: HolderState & { checkedOut: string | null }, branch: string, cardId: string): boolean {
  return s.checkedOut !== branch || holderUse(s, branch, cardId) === 'free';
}

export function holderOf(root: string, path: string): string {
  const segs = relative(real(root), real(path)).split(sep);
  return segs[0] === WORKER_TREES && segs[1] ? segs[1] : segs[0];
}

/** Where a new card branch starts: the base, brought up to its upstream when it has one. The
 *  local base is fast-forwarded only when no checkout has it; a checked-out base stays put and
 *  the branch starts at the upstream instead. Diverged, local-only or offline: the local base. */
async function fetchedBase(repo: string, base?: string): Promise<string> {
  if (!base) return 'HEAD';
  const local = headRef(base);
  const remote = await git(repo, ['config', `branch.${base}.remote`]);
  // `<name>@{upstream}` takes only a short name, which may be ambiguous; for-each-ref takes the full ref.
  const up = await git(repo, ['for-each-ref', '--format=%(upstream)', local]);
  if (!remote || remote === '.' || !up?.startsWith('refs/remotes/')) return local;
  if (await git(repo, ['fetch', '--quiet', remote], FETCH_TIMEOUT_MS) === null) return local;
  if (await git(repo, ['merge-base', '--is-ancestor', local, up]) === null) return local;
  await git(repo, ['fetch', '--quiet', '.', `${up}:${local}`]);
  return up;
}

export interface CloneRefusal {
  error: string;
  /** Set when uncommitted work is what blocks the card, so someone is told to clean it up. */
  dirty?: { path: string; count: number; deadHolder?: boolean; files?: string[]; holder?: string; branch?: string; head?: string; keep?: boolean; parkFailed?: boolean;
    /** The files are in the claimant's own card folder, so only its own assignee can be left waiting on them. */
    own?: boolean;
    /** git will not carry these files to the card's branch, so a keep cannot start the card. */
    noKeep?: boolean };
  /** Set when retrying cannot help (a park git refused, a broken tree, a failed worktree add),
   *  so automatic wakes wait for the Boss instead of re-spawning on the same failure. */
  hold?: boolean;
  /** Set when a live agent holds the branch, so the pool waits for it instead of reclaiming the card every pass. */
  busyHolder?: { holder: string; path: string; branch: string; runsOnly?: boolean };
  /** Set when the drive is too full for a new Unity checkout: a typed wait on the card that ends by itself. */
  lowDisk?: LowDiskHold;
  /** Set when the start cleared files and then failed, so the card can still name the saved copy. */
  discarded?: DiscardedFiles;
}

/** The index holds exactly `target`'s tree and the working files match the index: nothing here
 *  is anyone's work that `target` does not already contain. */
export async function indexIsTarget(dir: string, target: string): Promise<boolean> {
  const tree = await git(dir, ['write-tree']);
  const want = await git(dir, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`]);
  if (!tree || !want || tree !== want) return false;
  const status = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return status !== null && withoutMountLinks(dir, status.split('\n').filter(Boolean)).every((l) => l[1] === ' ');
}

/** Leftover work parked as one commit on the earlier card's branch before the next card started. */
export interface ParkedWork { branch: string; sha: string; count: number }

/** Commits a card start found on a detached HEAD that no branch held, now kept on `branch`. */
export interface RescuedWork { branch: string; sha: string; message: string }
/** Uncommitted files a discard cleared; `git stash apply <ref>` brings them back. */
export interface DiscardedFiles { holder: string; path: string; ref: string; count: number; /** Set when the start cleared them itself, to switch. */ blockers?: string[] }

/** The known card id a rescued commit's message names (the longest, so a short id inside a longer one loses), else null. */
export function rescuedCardId(message: string, ids: readonly string[]): string | null {
  return [...ids].sort((a, b) => b.length - a.length).find((id) => id && message.includes(id)) ?? null;
}

/** The unfinished git operation a worktree is stopped in, if any: committing there would record it half done. */
export async function midOperation(dir: string): Promise<string | undefined> {
  if (await git(dir, ['ls-files', '-u'])) return 'a merge with unmerged files';
  const names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
  const paths = (await git(dir, ['rev-parse', '--path-format=absolute', ...names.flatMap((n) => ['--git-path', n])]))?.split('\n') ?? [];
  const i = paths.findIndex((p) => existsSync(p));
  return i < 0 ? undefined : `an unfinished operation (${names[i]})`;
}

/** Stages every uncommitted file of `mine`, and none of the other rows (mount links, editor state). */
async function stageFiles(dir: string, all: string[], mine: string[]): ReturnType<typeof gitRun> {
  const left = all.filter((r) => !mine.includes(r)).map((r) => literal(rowPath(r)));
  const added = await gitRun(dir, ['add', '--all']);
  return added.out !== null && left.length ? gitRun(dir, ['reset', '-q', '--', ...left]) : added;
}

/** Outside refs/heads, so a saved copy is never taken for a branch of the card. */
const DISCARD_REFS = 'refs/camp-discard';
/** A raw diff row with a submodule or nested repo on either side: a saved tree would not hold its files. */
const GITLINK_ROW = /^:(?:160000 \d{6}|\d{6} 160000) /m;

/** Clears the staged, unstaged and untracked files in `dir` after saving them as a stash-shaped commit on a ref
 *  (`git stash apply <ref>` brings them back). Ignored files, mount links and the folder stay. When a full copy
 *  cannot be saved, nothing is changed. */
export async function discardFiles(dir: string, label: string): Promise<{ ref: string; count: number } | { failed: string }> {
  const op = await midOperation(dir);
  if (op) return { failed: `it is stopped in ${op}` };
  const all = await statusRows(dir);
  const mine = cardRows(dir, all);
  const head = await headOf(dir);
  const index = await git(dir, ['write-tree']);
  if (!head || !index) return { failed: 'its index cannot be read' };
  const got = await saveCopy(dir, label, all, mine, head, index);
  if ('failed' in got) {
    await git(dir, ['read-tree', index]);
    return got;
  }
  const { ref } = got;
  const reset = await gitRun(dir, ['reset', '-q', '--hard', 'HEAD']);
  if (reset.out === null || await dirtyCount(dir)) return { failed: `not every file could be cleared (${reset.err.replace(/\s+/g, ' ') || 'some are still there'}); the copy is on ${ref}` };
  return { ref, count: mine.length };
}

/** Saves `mine` as a stash-shaped commit on a ref under DISCARD_REFS. It leaves them staged: the caller puts
 *  the index (`index`, the tree it had) back or resets it. */
async function saveCopy(dir: string, label: string, all: string[], mine: string[], head: string, index: string): Promise<{ ref: string } | { failed: string }> {
  if ((await stageFiles(dir, all, mine)).out === null) return { failed: 'git could not read every file to save a copy' };
  const staged = await git(dir, ['diff', '--cached', '--raw', '--no-prefix', 'HEAD']);
  const unstaged = await git(dir, ['diff', '--raw', '--no-prefix']);
  if (staged === null || unstaged === null) return { failed: 'git could not compare the files' };
  if (GITLINK_ROW.test(staged) || GITLINK_ROW.test(unstaged)) return { failed: 'the changes include a submodule or a nested git repo, whose files a saved copy would not hold' };
  const tree = await git(dir, ['write-tree']);
  const before = tree && await git(dir, ['commit-tree', index, '-p', head, '-m', `index before discard for ${label}`]);
  const saved = before && await git(dir, ['commit-tree', tree, '-p', head, '-p', before, '-m', `discarded for ${label}: ${mine.length} uncommitted files from ${dir}`]);
  const ref = `${DISCARD_REFS}/${label}/${saved}`;
  if (!saved || await git(dir, ['update-ref', ref, saved]) === null) return { failed: 'a copy could not be saved' };
  return { ref };
}

/** Clears the untracked files that stop a switch to `target` because it tracks the same paths, after saving them
 *  as a discard does and checking that the copy gives back the same bytes. Null, with nothing changed, when there
 *  are none, one is not a plain file on both sides, or the copy could not be made. `restore` puts back the missing
 *  ones and returns those that do not hold their own bytes. */
async function setAsideBlockers(dir: string, target: string, label: string): Promise<{ ref: string; files: string[]; restore: () => string[]; done: () => void } | null> {
  if (await midOperation(dir)) return null;
  const all = await statusRows(dir);
  const listed = await git(dir, ['ls-tree', '-r', '-z', '--full-tree', target]);
  if (listed === null) return null;
  const tracked = new Map(listed.split('\0').filter(Boolean).map((e) => [e.slice(e.indexOf('\t') + 1), e.slice(0, e.indexOf(' '))]));
  const mine = cardRows(dir, all).filter((r) => r.startsWith('?? ') && tracked.has(rowPath(r)));
  const files = mine.map(rowPath);
  const plain = (p: string): boolean => {
    try { return lstatSync(join(dir, p)).isFile() && tracked.get(p)!.startsWith('100'); } catch { return false; }
  };
  if (!files.length || !files.every(plain)) return null;
  const head = await headOf(dir);
  const index = await git(dir, ['write-tree']);
  if (!head || !index) return null;
  const copy = campTempDir('set-aside');
  const done = (): void => removeTreeSync(copy);
  let ref = '';
  try {
    const got = await saveCopy(dir, label, all, mine, head, index);
    // checkout-index runs the same filters a later restore from the ref would.
    if ('ref' in got && await git(dir, ['checkout-index', '-f', `--prefix=${copy}/`, '--', ...files]) !== null
      && files.every((p) => readFileSync(join(copy, p)).equals(readFileSync(join(dir, p))))) ref = got.ref;
  } finally {
    await git(dir, ['read-tree', index]);
    if (!ref) done();
  }
  if (!ref) return null;
  const restore = (): string[] => files.filter((p) => {
    try {
      if (!existsSync(join(dir, p))) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        copyFileSync(join(copy, p), join(dir, p));
      }
      return !readFileSync(join(dir, p)).equals(readFileSync(join(copy, p)));
    } catch { return true; }
  });
  try {
    for (const p of files) unlinkSync(join(dir, p));
  } catch { /* A file left in place stops the switch again, and the caller restores the rest. */ }
  return { ref, files, restore, done };
}

/** Commits every uncommitted file in `dir` (not ignored, no mount links or editor state) to the branch it is on,
 *  hooks on, dated by the newest of those files. On a refused commit the index goes back to exactly what it was;
 *  the files are never touched. */
export async function parkFiles(dir: string, label: string, body: (count: number) => string): Promise<{ sha: string; count: number } | { failed: string }> {
  const op = await midOperation(dir);
  if (op) return { failed: `it is stopped in ${op}` };
  const all = await statusRows(dir);
  const mine = cardRows(dir, all);
  const tree = await git(dir, ['write-tree']);
  if (!tree) return { failed: 'its index cannot be written' };
  const newest = Math.max(0, ...mine.map((r) => { try { return lstatSync(join(dir, rowPath(r))).mtimeMs; } catch { return 0; } })) || Date.now();
  const day = new Date().toISOString().slice(0, 10);
  let done = await stageFiles(dir, all, mine);
  if (done.out !== null) done = await gitRun(dir, ['commit', '-q', `--date=@${Math.floor(newest / 1000)} +0000`, '-m', `${PARK_COMMIT_SUBJECT}${label} (${day})`, '-m', body(mine.length)]);
  if (done.out === null) {
    await git(dir, ['read-tree', tree]);
    return { failed: done.err || 'git commit failed' };
  }
  if (await dirtyCount(dir)) return { failed: 'files are still uncommitted after the commit (a submodule, or a hook that writes files)' };
  return { sha: (await headOf(dir))!, count: mine.length };
}

/** Another agent's worktree on a branch of the card; `checkedOut` is HEAD for a detached one. */
export interface HolderTree { path: string; holder: string; branch: string; checkedOut: string }

/** Other agents' worktrees under a scratch root on a branch of the card. A detached one whose card commits are on
 *  no branch is pinned on a rescue branch first (card 851), which changes nothing in the worktree. `attached` leaves
 *  detached ones out, and then no git runs in any of them. */
export async function holderTrees(o: CloneRequest, { attached = false } = {}): Promise<HolderTree[]> {
  const list = await git(o.repo, ['worktree', 'list', '--porcelain']) ?? '';
  const ownId = basename(o.own);
  const out: HolderTree[] = [];
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const on = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!path || !existsSync(path) || (!on && !/^detached$/m.test(block))) continue;
    if (real(path) === real(o.dir) || inside(path, o.own)) continue;
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) continue;
    const holder = holderOf(root, path);
    if (holder === ownId) continue;
    const branch = on ?? (attached ? null : await pinDetachedHead(o, path, holder));
    if (branch && isCardCheckout(branch, o)) out.push({ path, holder, branch, checkedOut: on ?? 'HEAD' });
  }
  return out;
}

/** Why another holder's uncommitted files do not stand in this start's way, if they do not: the Boss answered keep
 *  for them as they are; the claimant's own worktree is already on the card's branch and holds work there (commits
 *  outside the base, or uncommitted files; a fresh folder an earlier start made is not work); or the holder's
 *  branch is superseded (its work is all inside the card's branch, and it has work outside the base). */
export async function holderExemption(o: Pick<CloneRequest, 'repo' | 'branch' | 'base' | 'own' | 'scratchRoots' | 'kept'>, h: { path: string; branch: string }): Promise<'kept' | 'own' | 'superseded' | null> {
  if (await isKept(o.kept, h.path)) return 'kept';
  if (h.branch === o.branch) return null;
  const card = await realTip(o.repo, o.branch);
  if (!card) return null;
  const inBase = async (sha: string): Promise<boolean> => !!o.base && isAncestor(o.repo, sha, headRef(o.base));
  for (const block of (await git(o.repo, ['worktree', 'list', '--porcelain']) ?? '').split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path && existsSync(path) && /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] === o.branch && isOwnCheckout(path, o.own, o.scratchRoots)
      && (!await inBase(card.sha) || await dirtyCount(path) > 0)) return 'own';
  }
  const theirs = await realTip(o.repo, h.branch);
  if (!theirs || theirs.sha === card.sha || !await isAncestor(o.repo, theirs.sha, card.sha)) return null;
  return await inBase(theirs.sha) ? null : 'superseded';
}

/** The card's git worktree, always on `branch`: the agent's own checkout already holding it, else
 *  the agent's one worktree at `dir` (made if absent), switched to the card's branch (made off the
 *  fetched base when new) after releasing it from any clean, idle holder in a scratch root.
 *  A refusal when none of that can be had safely, so the spawn fails rather than starting off the
 *  card's branch or taking a branch from under live or uncommitted work. */
export async function ensureCardClone(given: CloneRequest): Promise<{ cwd: string; parked?: ParkedWork; rescued?: RescuedWork; warnings?: string[]; prior?: PriorAssignee; saved?: string[]; discarded?: DiscardedFiles } | CloneRefusal> {
  const o = realRequest(given);
  const prior = await priorWork(o);
  if ('error' in prior) return prior;
  const got = await placeCardClone(o);
  if ('cwd' in got) seedVendorDirs(o.repo, got.cwd, o.vendorDirs);
  if ('cwd' in got && !got.created) await upToBase(o, got.cwd);
  return 'cwd' in got ? { cwd: got.cwd, ...(got.parked ? { parked: got.parked } : {}), ...(got.rescued ? { rescued: got.rescued } : {}), ...(got.discarded ? { discarded: got.discarded } : {}), ...(got.warnings ? { warnings: got.warnings } : {}), ...(prior.prior ? { prior: prior.prior } : {}), ...(prior.saved.length ? { saved: prior.saved } : {}) } : got;
}

/** Git records real paths (worktree gitdirs, module stores), so the folders a clone works in are spelled by their
 *  real path too: a scratch root reached through a symlink must not leave links that open from nowhere. The
 *  worktree's own folder is created later, so its parent is resolved. */
export const realRequest = <T extends CloneRequest>(given: T): T => ({
  ...given,
  own: realLoose(given.own),
  scratchRoots: given.scratchRoots.map(realLoose),
  dir: join(realLoose(dirname(given.dir)), basename(given.dir))
});

/** Another agent's worktree on a branch of this card (its id as a path segment), if any. */
export interface PriorAssignee {
  holder: string;
  branch: string;
  /** Set when that branch is not contained in the one the card starts on. */
  apart?: true;
  /** Branches this start committed holders' uncommitted files on, with the commit. */
  parked?: { branch: string; sha: string }[];
}

/** The start line naming who held the card's work before; '' when nobody did. */
export const priorAssigneeLine = (p: PriorAssignee | undefined): string =>
  p ? `PRIOR ASSIGNEE: ${p.holder} worked this card on branch ${p.branch}; ${p.apart ? 'that branch is not merged into yours' : 'its commits (if any) are on your branch'}, and its worktree may still hold notes.${p.parked?.length ? ` Uncommitted files were committed as ${p.parked.map((x) => `${x.sha.slice(0, 7)} on ${x.branch}`).join(', ')}; read them before you redo that work.` : ''}` : '';

/** testsReady with its worktree moved to the card's new clone, or null when the branch is not the
 *  one the tests sit on or the worktree already is the clone. A takeover drops the branch and moves
 *  the prior holder's folder, so with no branch recorded the clone is where the card's work is. */
export function movedTestsReady<T extends { branch?: string; worktree: string }>(ready: T | undefined, branch: string, cwd: string): T | null {
  if (!ready || (ready.branch && ready.branch !== branch) || ready.worktree === cwd) return null;
  return { ...ready, worktree: cwd };
}

/** Whether commit messages name a card: by its number when the id has one, else by the whole id. The last word of
 *  a word-named id (`...-lightning-look`) is not a number, and matches other cards' commits (card 945). */
function namesCard(messages: string, cardId: string): boolean {
  const num = /^(?:task-\d{14}-([A-Za-z0-9]+)|(?:card|task)-(\d+))$/.exec(cardId);
  const [name, edge] = num ? [num[1] ?? num[2], '[^0-9]'] : [cardId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), '[^A-Za-z0-9-]'];
  return new RegExp(`(^|${edge})${name}(${edge}|$)`).test(messages);
}

/** Saves a detached HEAD that is on no branch and holds unmerged commits of the card, as
 *  `rescue/<card>/<holder>-<sha7>` (a branch of the card, so the new claimer's start names it). They are the card's
 *  when it sits in the card's own folder, else when one of their messages names the card. Undefined otherwise, or
 *  when HEAD is already on a branch. */
async function pinDetachedHead(o: CloneRequest, path: string, holder: string): Promise<string | undefined> {
  const sha = await headOf(path);
  if (!sha) return undefined;
  // Repeatable: a retried start finds the branch an earlier start pinned at this very head.
  const name = cardRescueBranch(o.cardId, holder, sha);
  if ((await git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]))?.trim() === sha) return name;
  if ((await git(o.repo, ['branch', '--contains', sha, '--format=%(refname)']))?.trim()) return undefined;
  const msgs = await git(o.repo, ['log', '-30', '--format=%B', sha, '--not', '--remotes', ...branchesButBackups()]);
  if (!msgs || !(basename(path) === cloneFolder(o.repo, o.cardId) || namesCard(msgs, o.cardId))) return undefined;
  return await git(o.repo, ['branch', name, sha]) === null ? undefined : name;
}

/** Other agents' worktrees on a branch of the card. One that is dirty refuses the start even when
 *  its branch has no commits (cardBranch skips such a branch, so the new assignee would start
 *  fresh and the edits would be orphaned), unless holderExemption passes it; the clean one is reported
 *  as the prior assignee. */
async function priorWork(o: CloneRequest): Promise<{ prior?: PriorAssignee; saved: string[] } | CloneRefusal> {
  const ownId = basename(o.own);
  let prior: PriorAssignee | undefined;
  const saved: string[] = [];
  for (const { path, holder, branch } of await holderTrees(o)) {
    if (branch !== o.branch) {
      const n = await dirtyCount(path);
      const why = n > 0 ? await holderExemption(o, { path, branch }) : null;
      if (why && why !== 'kept') saved.push(path);
      if (n > 0 && !why) {
        const found = { path, count: n, holder, branch, head: await headOf(path) };
        if (!o.liveHolder?.(holder)) {
          return {
            error: `${holder} (no longer live) left ${n} uncommitted files in ${path} on branch ${branch} of this card; record keep or discard on the card before ${ownId} can start`,
            dirty: { ...found, deadHolder: true, files: await dirtyFiles(path) }
          };
        }
        return { error: `${holder} left ${n} uncommitted files in ${path} on branch ${branch} of this card; ${o.branch} would start without them, so ask ${holder} to commit them (or move them) before ${ownId} takes the card`, dirty: { ...found, keep: true } };
      }
    }
    prior ??= { holder, branch };
  }
  return { ...(prior ? { prior } : {}), saved };
}

/** A branch already merged into the base (a reopened card) is fast-forwarded to the fetched
 *  base, so the card does not start behind it. Best effort: a failed merge leaves it as it was. */
async function upToBase(o: CloneRequest, dir: string): Promise<void> {
  if (!o.base || o.branch === o.base) return;
  if (await git(o.repo, ['merge-base', '--is-ancestor', headRef(o.branch), headRef(o.base)]) === null) return;
  await git(dir, ['merge', '--ff-only', '--quiet', await fetchedBase(o.repo, o.base)]);
}

/** Under core.ignorecase git matches worktree paths case-insensitively, so `worktree add` of a
 *  missing `<Repo>-Name` fails while `<Repo>-name` is registered ("missing but already registered
 *  worktree"). The agent's own case variant is its worktree; another's gets `-2`, `-3`, ... */
function caseFreeDir(o: CloneRequest, list: string, ignoreCase: boolean): string {
  if (!ignoreCase || existsSync(o.dir)) return o.dir;
  const registered = list.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  const clash = (d: string): string | undefined => registered.find((p) => p !== d && p.toLowerCase() === d.toLowerCase());
  const first = clash(o.dir);
  if (!first) return o.dir;
  if (existsSync(first) && inside(first, o.own)) return first;
  for (let n = 2; ; n++) {
    const d = `${o.dir}-${n}`;
    if (!clash(d) && (!existsSync(d) || registered.includes(d))) return d;
  }
}

/** `git worktree add` failures that clear on their own (a lock file, a full disk, a busy device);
 *  only these, and a run killed on its timeout, go unheld so the next wake retries. Any other failure repeats on every wake, so it
 *  is held until the Boss releases it. */
const TRANSIENT_ADD_FAILURE = /Unable to create .*\.lock|cannot lock ref|\.lock': File exists|No space left on device|Resource temporarily unavailable|Device or resource busy|Another git process seems to be running|Cannot allocate memory|Too many open files/;

/** `git worktree move` of `path` to the card's folder when that is free; false when git refuses. */
async function moveWorktree(o: CloneRequest, path: string, reason: string): Promise<boolean> {
  if (existsSync(o.dir)) return false;
  mkdirSync(dirname(o.dir), { recursive: true });
  const moved = moveWorktreeGuarded(path, o.dir, { reason, by: basename(o.own) }, (a) => git(o.repo, a));
  return !moved.refused && await moved.out !== null;
}

/** Moves a free folder of this repo to the card's absent folder, so the card starts in a warm checkout
 *  (the caller then switches it to the card's branch off the base). Free: an agent's `<Repo>-*`
 *  folder (never a sub-worker's or the main checkout) whose holder is this agent or has no live
 *  session, healthy, clean, with no Unity runs queued from it, and whose HEAD is already in the base or is
 *  the tip of the card's unmerged branch, so no unmerged work leaves it. A folder on that tip comes first,
 *  whatever its name: the card was worked there and branchRelease.ts took the branch off it. Then this agent's own, then its scratch root's. */
export async function recycleFolder(o: CloneRequest, list: string, repoTop: string): Promise<void> {
  if (!o.base) return;
  const ownId = basename(o.own);
  const prefix = cloneFolder(o.repo, '');
  const ownRoot = o.scratchRoots.find((r) => inside(o.own, r));
  const branchTip = await git(o.repo, ['rev-parse', '--verify', '--quiet', headRef(o.branch)]);
  const tip = branchTip && await git(o.repo, ['merge-base', '--is-ancestor', branchTip, headRef(o.base)]) === null ? branchTip : null;
  const found: { path: string; holder: string; rank: number }[] = [];
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path || /^locked/m.test(block) || real(path) === repoTop || !existsSync(path)) continue;
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) continue;
    const segs = relative(real(root), real(path)).split(sep);
    const onTip = tip !== null && /^HEAD (.+)$/m.exec(block)?.[1] === tip;
    if (segs.length !== 2 || segs[0] === WORKER_TREES || (!onTip && !segs[1].startsWith(prefix))) continue;
    const holder = segs[0];
    if (holder !== ownId && (!o.liveHolder || o.liveHolder(holder) !== null)) continue;
    found.push({ path, holder, rank: onTip ? -1 : holder === ownId ? 0 : root === ownRoot ? 1 : 2 });
  }
  found.sort((a, b) => a.rank - b.rank);
  for (const c of found) {
    if ((o.queuedUnityRuns?.(c.holder, c.path) ?? 0) > 0 || (o.queuedJobs?.(c.holder, c.path) ?? 0) > 0) continue;
    // Cheapest refusal first, one git run per fact: each run is a fork of the main process, and a repo can hold hundreds of candidates.
    const head = await git(c.path, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (!head || (head !== tip && await git(o.repo, ['merge-base', '--is-ancestor', head, headRef(o.base)]) === null)) continue;
    const status = await git(c.path, ['status', '--porcelain', '--untracked-files=all']);
    if (status === null || withoutMountLinks(c.path, status.split('\n').filter(Boolean)).length > 0) continue;
    if (await moveWorktree(o, c.path, `reuse for card ${o.cardId}`)) return;
  }
}

async function placeCardClone(o: CloneRequest, vanished = false): Promise<{ cwd: string; created?: boolean; parked?: ParkedWork; rescued?: RescuedWork; warnings?: string[]; discarded?: DiscardedFiles } | CloneRefusal> {
  const repoCommon = await git(o.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!repoCommon) return { error: `${o.repo} is not a git repo` };
  const same = async (d: string): Promise<boolean> => (await commonDir(d)) === real(repoCommon);
  const repoTop = real(await git(o.repo, ['rev-parse', '--show-toplevel']) ?? o.repo);
  const broken = (d: string, r: SubmoduleReport): CloneRefusal => ({
    error: `${d} is a broken worktree (HEAD or status fails, the submodule repair did not fix it${r.errors.length ? `: ${r.errors.join('; ')}` : ''}); run git status there to see why, and remove it (git worktree remove in ${o.repo}) only once it holds no unmerged work`,
    hold: true
  });
  const dirty = (path: string, count: number, error: string): CloneRefusal => ({ error, dirty: { path, count } });
  // Only a submodule that is still unusable after the repair holds the card; one that is usable is a warning.
  const submoduleGate = async (d: string, r: SubmoduleReport): Promise<{ refusal?: CloneRefusal; warnings: string[] }> => {
    const v = await submoduleVerdict(d, r);
    if (!v.blocking.length) return { warnings: v.warnings };
    return { refusal: { error: `submodules of ${d} did not initialise, so the card cannot start there: ${v.blocking.join('; ')}`, hold: true }, warnings: v.warnings };
  };
  const warnings: string[] = [];

  await git(o.repo, ['worktree', 'prune']);
  const list = await git(o.repo, ['worktree', 'list', '--porcelain']);
  if (list === null) return { error: `could not read registered worktrees in ${o.repo}; ${o.branch} was not changed`, hold: true };
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path || /^branch (.+)$/m.exec(block)?.[1] !== `refs/heads/${o.branch}`) continue;
    if (!existsSync(path)) continue;
    // Only the card's own worktree is repaired and checked; a foreign holder is released, not taken.
    // The agent's own folder under another scratch root is its own too while it holds uncommitted files.
    const mine = inside(path, o.own) || (isOwnCheckout(path, o.own, o.scratchRoots) && await dirtyCount(path) > 0);
    // Before anything below writes the index. A folder whose holder is not live is about to become this card's.
    const heldIn = o.scratchRoots.find((r) => inside(path, r));
    if (mine || (heldIn && !o.liveHolder?.(holderOf(heldIn, path)))) await clearOrphanLocks(path, git, { onLock: o.onLock, procs: o.procs });
    const subs = mine ? await ensureSubmodules(path) : { worktree: path, fixed: [], errors: [], skipped: [] };
    if (!await healthy(path)) return broken(path, subs);
    if (mine) {
      const g = await submoduleGate(path, subs);
      if (g.refusal) return g.refusal;
      warnings.push(...g.warnings);
      // A legacy `<Repo>-<agent>` folder (or any other) holding this card is renamed to the card's
      // folder, unless Unity runs queued from it would be stranded; then it is used where it is.
      const moved = real(path) !== real(o.dir) && (o.queuedUnityRuns?.(basename(o.own), path) ?? 0) === 0 && await moveWorktree(o, path, `rename to card ${o.cardId}'s folder`);
      return { cwd: real(moved ? o.dir : path), ...(warnings.length ? { warnings } : {}) };
    }
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) {
      if (real(path) === repoTop) return { error: `branch ${o.branch} is checked out in the main checkout ${path}; switch it off there first` };
      return { error: `branch ${o.branch} is checked out at ${path}, outside the agents' scratch; switch it off there first` };
    }
    const holder = holderOf(root, path);
    const ownId = basename(o.own);
    // The holder can be the claimant: its own folder in another scratch root.
    const held = factsForClaimant(o, holder, ownId);
    const busy = (s: HolderState): CloneRefusal => ({ error: inUseWhy(s, { holder, branch: o.branch }, ownId), busyHolder: { holder, path, branch: o.branch } });
    const state = holderState(held, holder, path);
    if (holderUse(state, o.branch, o.cardId) !== 'free') return busy(state);
    const { live } = state;
    const n = await dirtyCount(path);
    if (n > 0) {
      const at = { path, count: n, holder, branch: o.branch, head: await headOf(path) };
      // A kept worktree falls through to the detach below: it moves only HEAD off the branch, at the same commit, so files and index stay.
      const keep = await isKept(o.kept, path);
      if (!live) {
        const gone = { ...at, deadHolder: true, files: await dirtyFiles(path) };
        if (keep) {
          // A switch that fails leaves the branch held, so the worktree add below can never succeed: refuse now and say why.
          const freed = await releaseFolder(held, { holder, path, branch: o.branch });
          if (typeof freed === 'object') return busy(freed.busy);
          if (freed === 'failed') {
            return { error: `branch ${o.branch} is checked out at ${path} by ${holder} (no longer live) with ${n} uncommitted files; the recorded keep could not detach that worktree, so ${ownId} cannot take the branch until it is detached or discarded`, dirty: gone };
          }
          break;
        }
        return { error: `branch ${o.branch} is checked out at ${path} by ${holder} (no longer live) with ${n} uncommitted files; record keep or discard on the card before ${ownId} can take it`, dirty: gone };
      }
      if (!keep) return { error: `branch ${o.branch} is checked out at ${path} with ${n} uncommitted files; its owner must commit them before ${ownId} can take the card`, dirty: { ...at, keep: true } };
    }
    // The card's folder moves to its new holder, Library and all; a move git refuses (another
    // filesystem, submodules) falls back to releasing the branch, and the card gets a new worktree.
    // A live holder's session still runs in that folder, so it only gives up the branch.
    const now = holderState(held, holder, path);
    if (holderUse(now, o.branch, o.cardId) !== 'free') return busy(now);
    if (!now.live && await moveWorktree(o, path, `${holder} is gone; its folder moves to card ${o.cardId}`)) break;
    const freed = await releaseFolder(held, { holder, path, branch: o.branch });
    if (typeof freed === 'object') return busy(freed.busy);
    if (freed === 'failed') return { error: `could not release branch ${o.branch} from ${path}` };
    break;
  }

  const dir = caseFreeDir(o, list, await git(o.repo, ['config', '--bool', 'core.ignorecase']) === 'true');
  if (dir !== o.dir) return placeCardClone({ ...o, dir });
  if (!existsSync(o.dir)) await recycleFolder(o, list, repoTop);
  if (existsSync(o.dir)) {
    if (!await same(o.dir)) return { error: `${o.dir} exists and is not a worktree of ${o.repo}` };
    await clearOrphanLocks(o.dir, git, { onLock: o.onLock, procs: o.procs });
    const subs = await ensureSubmodules(o.dir);
    if (!await healthy(o.dir)) return broken(o.dir, subs);
    const gate = await submoduleGate(o.dir, subs);
    if (gate.refusal) return gate.refusal;
    warnings.push(...gate.warnings);
    const n = await dirtyCount(o.dir);
    const headName = await git(o.dir, ['symbolic-ref', '-q', 'HEAD']);
    const on = headName?.startsWith('refs/heads/') ? headName.slice('refs/heads/'.length) : 'HEAD';
    if (on === o.branch) return { cwd: real(o.dir), ...(warnings.length ? { warnings } : {}) };
    // Queued or running Unity runs were requested from this worktree: switching it would strand them.
    const queued = o.queuedUnityRuns?.(basename(o.own), o.dir) ?? 0;
    const where = on === 'HEAD' ? 'a detached checkout' : `branch ${on}`;
    if (queued > 0) return { error: `${where} is checked out at ${o.dir}, and ${basename(o.own)} has ${queued} Unity runs queued or running there; ${o.branch} cannot take that worktree until they finish, and the start is retried on a later wake`, busyHolder: { holder: basename(o.own), path: o.dir, branch: o.branch, runsOnly: true } };
    const has = await git(o.repo, ['rev-parse', '--verify', '--quiet', headRef(o.branch)]);
    const start = has ? headRef(o.branch) : await fetchedBase(o.repo, o.base);
    let rescued: RescuedWork | undefined;
    if (on === 'HEAD' && !await git(o.dir, ['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes'])) {
      // Commits on no branch would be lost by the switch: keep them on a branch of their own first.
      const sha = await git(o.dir, ['rev-parse', 'HEAD']);
      const rescue = sha ? agentRescueBranch(basename(o.own), sha) : '';
      if (!sha || await git(o.dir, ['branch', '--force', rescue, sha]) === null) {
        return { error: `${o.dir} has a detached HEAD with commits on no branch and they could not be saved on a rescue branch; put them on a branch before ${o.branch} can start there`, hold: true };
      }
      rescued = { branch: rescue, sha, message: (await git(o.dir, ['log', '-1', '--format=%B', sha])) ?? '' };
    }
    // A switch cut off after the index moved but before HEAD did leaves the target's own files
    // staged under the old branch. Parking them would commit the target's tree onto the old card.
    const finishing = n > 0 && await indexIsTarget(o.dir, start);
    // A detached HEAD already at the card branch's tip: the switch only attaches it, so uncommitted files stay as they are.
    const attaching = on === 'HEAD' && !!has && has === await headOf(o.dir);
    let parked: ParkedWork | undefined;
    let discarded: DiscardedFiles | undefined;
    /** A refusal the Boss answers with keep or discard: the files are on no branch of their own. */
    const ownQuestion = async (error: string, noKeep?: boolean): Promise<CloneRefusal> => ({
      error,
      dirty: { path: o.dir, count: n, files: await dirtyFiles(o.dir), holder: basename(o.own), branch: on, head: await headOf(o.dir), parkFailed: true, own: true, ...(noKeep ? { noKeep } : {}) }
    });
    /** The switch below takes these uncommitted files to the card's branch as they are. */
    let carried = false;
    const kept = n > 0 && (o.answer === 'keep' || await isKept(o.kept, o.dir));
    // A switch that only attaches HEAD leaves the files where they are, but a recorded discard still clears them.
    if (n > 0 && !finishing && (!attaching || o.answer === 'discard')) {
      // Files left on the base or a detached HEAD have no card to own them, so nothing commits them unasked.
      const unowned = on === 'HEAD' || on === o.base;
      const op = await midOperation(o.dir);
      if (op) return { ...dirty(o.dir, n, `${o.dir} is stopped in ${op} with ${n} uncommitted files; finish or abort it there before ${o.branch} can start (keep and discard do not apply until then)`), hold: true };
      if (o.answer === 'discard') {
        const cleared = await discardFiles(o.dir, o.cardId);
        if ('failed' in cleared) return ownQuestion(`discard was not applied: ${cleared.failed}`);
        discarded = { holder: basename(o.own), path: o.dir, ...cleared };
      } else if (kept || (!rescued && on === 'HEAD' && cardRows(o.dir, await statusRows(o.dir)).every((r) => r.startsWith('?? ')))) {
        // New files alone go along too (a card may forbid committing them); git refuses to overwrite any.
        carried = true;
      } else if (!rescued && unowned) {
        const where = on === 'HEAD' ? 'a detached HEAD' : on;
        return ownQuestion(`${o.dir} is on ${where}, not a card branch its ${n} uncommitted files can be committed on; record dirtyWorktreeResolution keep on the card (they go along to ${o.branch}) or discard (a copy is saved, then they are cleared)`);
      } else {
        // Only a branch is parked on. Rescued commits have one: HEAD moves onto it, and no file or index changes.
        const branch = rescued ? rescued.branch : on;
        const moved = branch !== on;
        const at = await headOf(o.dir);
        const done = moved && await git(o.dir, ['symbolic-ref', 'HEAD', headRef(branch)]) === null
          ? { failed: 'HEAD could not be moved onto it' }
          : await parkFiles(o.dir, branch.split('/').pop() ?? branch, (count) => `${count} uncommitted files in ${o.dir} when ${o.branch} started; parked by the harness.`);
        if ('failed' in done) {
          const why = `could not park the ${n} uncommitted files in ${o.dir} on ${branch} (${done.failed}), so ${o.branch} cannot start there`;
          if (!unowned) return { ...dirty(o.dir, n, `${why}; commit them on ${branch} by hand`), hold: true };
          if (moved && at) await git(o.dir, ['update-ref', '--no-deref', 'HEAD', at]);
          return { ...await ownQuestion(`${why}; record dirtyWorktreeResolution keep or discard on the card`), hold: true };
        }
        parked = { branch, sha: done.sha, count: done.count };
      }
    }
    // Editor state is no one's work, and an edit the target branch also changed would stop the switch.
    if (isUnityTree(o.dir)) {
      const edited = (await git(o.dir, ['diff', '--name-only', '--diff-filter=MD', '-z', 'HEAD', '--', EDITOR_DIR]))?.split('\0').filter(Boolean) ?? [];
      if (edited.length) await git(o.dir, ['checkout', '-q', 'HEAD', '--', ...edited.map(literal)]);
    }
    // --no-track: off origin/<base> git would set it as upstream, and a push hook would then
    // send card commits straight to the base unreviewed. --discard-changes only when the index
    // and tree are the target's own, so nothing is lost.
    const force = finishing && !attaching ? ['--discard-changes'] : [];
    const switchArgs = has ? ['switch', ...force, o.branch] : ['switch', ...force, '--no-track', '-c', o.branch, start];
    let sw = await gitRun(o.dir, switchArgs);
    // Leftover copies of files the target tracks: saved and cleared, unless a recorded keep speaks for them.
    if (sw.out === null && carried && !kept && FILES_BLOCK_SWITCH.test(sw.err)) {
      const aside = await setAsideBlockers(o.dir, start, o.cardId);
      if (aside) {
        sw = await gitRun(o.dir, switchArgs);
        // A failed switch can still have written the branch's files (a post-checkout hook), so what is not back is named.
        const gone = sw.out === null ? aside.restore() : aside.files;
        if (gone.length) discarded = { holder: basename(o.own), path: o.dir, ref: aside.ref, count: gone.length, blockers: gone };
        aside.done();
      }
    }
    if (sw.out === null && !vanished && !existsSync(o.dir)) {
      // The worktree vanished mid-call (scratch cleanup, a racing delete): drop its stale registration and place it afresh once.
      await git(o.repo, ['worktree', 'prune']);
      const again = await placeCardClone(o, true);
      return discarded ? { ...again, discarded } : again;
    }
    if (sw.out === null) {
      // Any other failure (a stale index.lock, say) is not the files' fault, and must not offer to clear them.
      if (carried && FILES_BLOCK_SWITCH.test(sw.err)) return ownQuestion(`${kept ? 'the recorded keep was not applied: ' : ''}git will not carry the ${n} uncommitted files in ${o.dir} to ${o.branch} (${sw.err.replace(/\s+/g, ' ')}); record dirtyWorktreeResolution discard on the card (a copy is saved, then they are cleared), or move them out of the way`, true);
      // A refusal here loses the discard's card note, so the error says where the copy is.
      const state = discarded?.blockers ? ` (cleared and not put back: ${discarded.blockers.join(', ')}; saved: git cat-file --filters ${discarded.ref}:<file>)`
        : discarded ? ` (${discarded.count} discarded files are saved: git stash apply ${discarded.ref})` : n > 0 && !finishing ? ` (${n} uncommitted files parked: no)` : '';
      return { error: withGit(`could not switch ${o.dir} to ${o.branch} off ${has ? o.branch : start}${state}`, sw.err), ...(discarded ? { discarded } : {}) };
    }
    return { cwd: real(o.dir), created: !has, ...(parked ? { parked } : {}), ...(rescued ? { rescued } : {}), ...(discarded ? { discarded } : {}), ...(warnings.length ? { warnings } : {}) };
  }
  mkdirSync(dirname(o.dir), { recursive: true }); // o.dir itself is absent here, so a killed add below may remove it
  const has = await git(o.repo, ['rev-parse', '--verify', '--quiet', headRef(o.branch)]);
  const start = has ? '' : await fetchedBase(o.repo, o.base);
  const low = o.lowDisk?.();
  // Read from the commit, since the folder does not exist yet. A failed ls-tree holds nothing.
  if (low && await git(o.repo, ['ls-tree', '--name-only', has ? headRef(o.branch) : start, 'ProjectSettings/ProjectVersion.txt'])) {
    return { error: `a new Unity checkout waits for disk space (${low.freeGb} GB free, limit ${low.limitGb} GB)`, lowDisk: low };
  }
  const added = has
    ? await gitRun(o.repo, ['worktree', 'add', o.dir, o.branch], o.addTimeoutMs)
    : await gitRun(o.repo, ['worktree', 'add', '--no-track', '-b', o.branch, o.dir, start], o.addTimeoutMs);
  // git worktree add leaves submodule folders empty; each gets its own module gitdir here, so an
  // agent never copies one from another worktree whose gitdir a prune later removes.
  const subs = added.out !== null && await same(o.dir) ? await ensureSubmodules(o.dir) : null;
  if (added.out === null && added.killed) {
    // A killed add leaves a registered, half-checked-out tree (still locked as initializing, hence
    // -f -f) and its new branch; the retry would reuse both, so undo what this call made.
    const undone = removeWorktreeGuarded(o.dir, { reason: 'undo a killed worktree add', force: 2, by: basename(o.own) }, (a) => git(o.repo, a));
    if (undone.refused === undefined) {
      await undone.out;
      if (existsSync(o.dir)) removeTreeSync(o.dir);
    }
    await git(o.repo, ['worktree', 'prune']);
    await o.afterKilledRollback?.();
    // A hook that outlived the kill can rebuild the dir after the rollback; nothing may be reused then.
    // Checked before the branch is deleted, so a held result has not already lost it.
    const wanted = realLoose(o.dir);
    const worktrees = await git(o.repo, ['worktree', 'list', '--porcelain']);
    if (worktrees === null) {
      return { error: withGit(`git worktree add ${o.dir} (${o.branch}) was killed and registration could not be checked; the branch was kept`, added.err), hold: true };
    }
    const registered = worktrees.split('\n')
      .some((l) => l.startsWith('worktree ') && realLoose(l.slice('worktree '.length)) === wanted);
    if (existsSync(o.dir) || registered) {
      return { error: withGit(`git worktree add ${o.dir} (${o.branch}) was killed and the rollback left ${o.dir} ${existsSync(o.dir) ? 'on disk' : 'registered'}; remove it by hand`, added.err), hold: true };
    }
    if (!has) await git(o.repo, ['branch', '-D', o.branch]);
    return { error: withGit(`git worktree add ${o.dir} (${o.branch} off ${start || o.branch}) was killed after ${o.addTimeoutMs ?? CLONE_TIMEOUT_MS} ms in ${o.repo}; rolled back for the next wake`, added.err) };
  }
  const addGate = subs ? await submoduleGate(o.dir, subs) : { warnings: [] as string[] };
  if (added.out === null || !await same(o.dir) || !await healthy(o.dir) || addGate.refusal) {
    const why = [added.err, ...(subs?.errors ?? [])].filter(Boolean).join('; ');
    return { error: withGit(`git worktree add ${o.dir} (${o.branch} off ${start || o.branch}) failed in ${o.repo}`, why), ...(added.out === null && TRANSIENT_ADD_FAILURE.test(added.err) ? {} : { hold: true }) };
  }
  warnings.push(...addGate.warnings);
  return { cwd: real(o.dir), created: !has, ...(warnings.length ? { warnings } : {}) };
}
