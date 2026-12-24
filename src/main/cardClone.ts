import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ensureSubmodules, submoduleVerdict, type SubmoduleReport } from './worktreeSubmodules';
import { resolveProjectInWorkspace } from './unityBroker';
import { withoutMountLinks } from './mountLinks';
import { seedVendorDirs, vendorDirsForRepo } from './vendorDirs';
import { PARK_COMMIT_SUBJECT } from '../shared/parkCommit';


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
const realLoose = (p: string): string => { try { return realpathSync(p); } catch { const up = dirname(p); return up === p ? p : `${realLoose(up).replace(/[\\/]$/, '')}${sep}${basename(p)}`; } };
const inside = (p: string, root: string): boolean => { const r = real(root); const q = real(p); return q === r || q.startsWith(r + sep); };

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

/** Untracked files count: a new file is a card's uncommitted work as much as an edit is. */
export async function dirtyCount(dir: string): Promise<number> {
  const s = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return s ? withoutMountLinks(dir, s.split('\n').filter(Boolean)).length : 0;
}

/** The checked-out commit of a worktree; a dirty-worktree wait lifts when it moves. */
async function headOf(dir: string): Promise<string | undefined> {
  return (await git(dir, ['rev-parse', 'HEAD']))?.trim() || undefined;
}

export async function dirtyFiles(dir: string): Promise<string[]> {
  const s = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return withoutMountLinks(dir, (s ?? '').split('\n').map((l) => l.trimEnd()).filter(Boolean)).slice(0, 20);
}

const branchPrefix = (agentName: string): string => agentName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
/** `name/card` as a branch name. */
export const cloneBranch = (agentName: string, cardId: string): string =>
  `${branchPrefix(agentName)}/${cardId.replace(/[^A-Za-z0-9._-]+/g, '-')}`;
/** Whether a branch is a card's: the card id is one of its path segments. */
export const branchCarries = (branch: string, cardId: string): boolean => branch.split('/').includes(cardId);
/** `<card>-c2` / `<card>-r2`: a later round of the card. Any other suffix may be a longer card id. */
const isContinuation = (segment: string, cardId: string): boolean =>
  segment.startsWith(`${cardId}-`) && /^[cr]\d+$/.test(segment.slice(cardId.length + 1));
/** Whether a live holder's branch may be its own card's: the card id as a segment, any
 *  `<card>-...` last segment, or the card's tests branch. Errs toward keeping the holder. */
const holdersBranch = (branch: string, h: LiveHolder & { card: string }): boolean =>
  branchCarries(branch, h.card) || (branch.split('/').pop() ?? '').startsWith(`${h.card}-`) || branch === h.testsBranch;
/** A card's worktree of a repo, `<Repo>-<card number>` (card 2180): whoever holds the card works in
 *  that folder, and a new card takes over a finished one before a worktree is added, so the Unity
 *  Library stays warm (Lime 2026-11-29). The number is the part after `task-<stamp>-`, else the id. */
export const cloneFolder = (repo: string, cardId: string): string =>
  `${basename(repo)}-${CARD_STAMP.exec(cardId)?.[1] ?? cardId}`.replace(/[^A-Za-z0-9._-]+/g, '-');
/** `task-<14-digit stamp>-<n>`: the stamp is dropped from the folder name. */
const CARD_STAMP = /^task-\d{14}-([A-Za-z0-9]+)$/;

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
}

/** The branch a card's work is on: of testsReady.branch, and every local branch not yet merged
 *  into the base that has the card id as a path segment (named in the card's text or not), the
 *  one built on the others (else the newest commit). The `<name>/<card>` convention when none
 *  exists yet. Throws CardContextError when testsReady names a branch the repo does not have. */
export async function cardBranch(o: BranchRequest): Promise<string> {
  const refs = await git(o.repo, ['for-each-ref', 'refs/heads', '--format=%(committerdate:unix) %(refname)']) ?? '';
  const when = new Map<string, number>();
  for (const line of refs.split('\n')) {
    const m = /^(\d+) (.+)$/.exec(line.trim());
    if (m) when.set(m[2].replace(/^refs\/heads\//, ''), Number(m[1]));
  }
  const id = o.cardId;
  const tests = o.testsBranch?.trim();
  if (tests && !when.has(tests)) throw new CardContextError(`testsReady.branch ${tests} is not a local branch of ${o.repo}`);
  const named = new Set<string>();
  for (const b of when.keys()) if (branchCarries(b, id)) named.add(b);
  // A continuation (`<name>/<card>-c2`) counts only when the card's text names it and it is on
  // the assignee's own prefix; `<card>-<word>` is another card's id, never a continuation.
  const own = `${branchPrefix(o.agentName)}/`;
  for (const m of (o.text ?? '').matchAll(/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g)) {
    const b = m[0].replace(/[.,;:]+$/, '');
    if (branchCarries(b, id) || (b.startsWith(own) && isContinuation(b.split('/').pop()!, id))) named.add(b);
  }
  const wanted = new Set<string>(tests ? [tests] : []);
  for (const b of named) {
    if (b === o.base || !when.has(b)) continue;
    if (o.base && await git(o.repo, ['merge-base', '--is-ancestor', headRef(b), headRef(o.base)]) !== null) continue;
    wanted.add(b);
  }
  const ancestor = async (a: string, b: string): Promise<boolean> => await git(o.repo, ['merge-base', '--is-ancestor', headRef(a), headRef(b)]) !== null;
  let best: string | null = null;
  for (const b of wanted) {
    if (best === null) { best = b; continue; }
    // A branch built on another is the newer work whatever the clock says.
    if (await ancestor(best, b) && !await ancestor(b, best)) best = b;
    else if (!await ancestor(b, best) && when.get(b)! > when.get(best)!) best = b;
  }
  return best ?? cloneBranch(o.agentName, id);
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
}

export interface CloneRequest {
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
  /** Boss resolution for a dead/archived holder's dirty worktree on this card. */
  dirtyResolution?: 'keep' | 'discard';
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
  dirtyResolution?: 'keep' | 'discard';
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
/** Whether a branch-held wait is over: the worktree is gone or off the branch, or no Unity run is queued or running there and the holder is not live or is between turns on another card. */
export function branchHeldWaitEnds(s: { checkedOut: string | null; live: LiveHolder | null; queuedUnity: number }, branch: string, cardId: string): boolean {
  if (s.checkedOut !== branch) return true;
  if (s.queuedUnity > 0) return false;
  if (!s.live) return true;
  return s.live.atRest && s.live.card !== cardId;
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
  dirty?: { path: string; count: number; deadHolder?: boolean; files?: string[]; holder?: string; branch?: string; head?: string; keep?: boolean };
  /** Set when retrying cannot help (a park git refused, a broken tree, a failed worktree add),
   *  so automatic wakes wait for the Boss instead of re-spawning on the same failure. */
  hold?: boolean;
  /** Set when a live agent holds the branch, so the pool waits for it instead of reclaiming the card every pass. */
  busyHolder?: { holder: string; path: string; branch: string };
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
/** Hex digits of the commit in a rescue branch's name. */
const RESCUE_SHA_LEN = 7;

export interface ParkedWork { branch: string; sha: string; count: number }

/** Commits a card start found on a detached HEAD that no branch held, now kept on `branch`. */
export interface RescuedWork { branch: string; sha: string; message: string }

/** The known card id a rescued commit's message names (the longest, so a short id inside a longer one loses), else null. */
export function rescuedCardId(message: string, ids: readonly string[]): string | null {
  return [...ids].sort((a, b) => b.length - a.length).find((id) => id && message.includes(id)) ?? null;
}

/** Commits every staged, unstaged and untracked (not ignored) file in `dir` to its current branch,
 *  hooks on. On failure the index goes back to exactly what it was; the files are never touched. */
async function parkLeftovers(dir: string, branch: string, count: number, next: string): Promise<string | null> {
  const tree = await git(dir, ['write-tree']);
  if (!tree) return null;
  const day = new Date().toISOString().slice(0, 10);
  const card = branch.split('/').pop() ?? branch;
  const done = await git(dir, ['add', '--all']) !== null && await git(dir, ['commit', '-q',
    '-m', `${PARK_COMMIT_SUBJECT}${card} (${day})`,
    '-m', `${count} uncommitted files in ${dir} when ${next} started; parked by the harness.`]) !== null;
  if (done) return git(dir, ['rev-parse', 'HEAD']);
  await git(dir, ['read-tree', tree]);
  return null;
}

/** The card's git worktree, always on `branch`: the agent's own checkout already holding it, else
 *  the agent's one worktree at `dir` (made if absent), switched to the card's branch (made off the
 *  fetched base when new) after releasing it from any clean, idle holder in a scratch root.
 *  A refusal when none of that can be had safely, so the spawn fails rather than starting off the
 *  card's branch or taking a branch from under live or uncommitted work. */
export async function ensureCardClone(given: CloneRequest): Promise<{ cwd: string; parked?: ParkedWork; rescued?: RescuedWork; warnings?: string[]; prior?: PriorAssignee } | CloneRefusal> {
  // Git records real paths (worktree gitdirs, module stores), so the folders this clone works in are
  // spelled by their real path too: a scratch root reached through a symlink must not leave links that
  // open from nowhere. The worktree's own folder is created later, so its parent is resolved.
  const o: CloneRequest = {
    ...given,
    own: realLoose(given.own),
    scratchRoots: given.scratchRoots.map(realLoose),
    dir: join(realLoose(dirname(given.dir)), basename(given.dir))
  };
  const prior = await priorWork(o);
  if ('error' in prior) return prior;
  const got = await placeCardClone(o);
  if ('cwd' in got) seedVendorDirs(o.repo, got.cwd, o.vendorDirs);
  if ('cwd' in got && !got.created) await upToBase(o, got.cwd);
  return 'cwd' in got ? { cwd: got.cwd, ...(got.parked ? { parked: got.parked } : {}), ...(got.rescued ? { rescued: got.rescued } : {}), ...(got.warnings ? { warnings: got.warnings } : {}), ...(prior.prior ? { prior: prior.prior } : {}) } : got;
}

/** Another agent's worktree on a branch of this card (its id as a path segment), if any. */
export interface PriorAssignee { holder: string; branch: string }

/** The start line naming who held the card's work before; '' when nobody did. */
export const priorAssigneeLine = (p: PriorAssignee | undefined): string =>
  p ? `PRIOR ASSIGNEE: ${p.holder} worked this card on branch ${p.branch}; its commits (if any) are on your branch, and its worktree may still hold notes.` : '';

/** testsReady with its worktree moved to the card's new clone, or null when the branch is not the
 *  one the tests sit on or the worktree already is the clone. */
export function movedTestsReady<T extends { branch: string; worktree: string }>(ready: T | undefined, branch: string, cwd: string): T | null {
  if (!ready || ready.branch !== branch || ready.worktree === cwd) return null;
  return { ...ready, worktree: cwd };
}

/** Saves a detached HEAD that is on no branch and whose unmerged commits name the card, as
 *  `rescue/<card>/<holder>-<sha7>` (a branch of the card, so the new claimer's start names it). Undefined when
 *  HEAD is already on a branch or no commit of it names the card's number. */
async function pinDetachedHead(o: CloneRequest, path: string, holder: string): Promise<string | undefined> {
  const sha = await headOf(path);
  if (!sha) return undefined;
  // Repeatable: a retried start finds the branch an earlier start pinned at this very head.
  const again = `rescue/${o.cardId}/${holder}-${sha.slice(0, 7)}`;
  if ((await git(o.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${again}`]))?.trim() === sha) return again;
  if ((await git(o.repo, ['branch', '--contains', sha, '--format=%(refname)']))?.trim()) return undefined;
  const num = o.cardId.split('-').pop() ?? o.cardId;
  const msgs = await git(o.repo, ['log', '-30', '--format=%B', sha, '--not', '--remotes', '--branches']);
  if (!msgs || !new RegExp(`(^|[^0-9])${num}([^0-9]|$)`).test(msgs)) return undefined;
  const name = `rescue/${o.cardId}/${holder}-${sha.slice(0, 7)}`;
  return await git(o.repo, ['branch', name, sha]) === null ? undefined : name;
}

/** Other agents' worktrees on a branch of the card. One that is dirty refuses the start even when
 *  its branch has no commits (cardBranch skips such a branch, so the new assignee would start
 *  fresh and the edits would be orphaned); the clean one is reported as the prior assignee. */
async function priorWork(o: CloneRequest): Promise<{ prior?: PriorAssignee } | CloneRefusal> {
  const list = await git(o.repo, ['worktree', 'list', '--porcelain']);
  if (list === null) return {};
  const ownId = basename(o.own);
  let prior: PriorAssignee | undefined;
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    let branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!path || !existsSync(path)) continue;
    if (!branch) {
      // Card 851: another holder's detached HEAD that carries this card's commits sits on no branch; pin it.
      if (!/^detached$/m.test(block) || real(path) === real(o.dir) || inside(path, o.own)) continue;
      const pinRoot = o.scratchRoots.find((r) => inside(path, r));
      if (!pinRoot || holderOf(pinRoot, path) === ownId) continue;
      branch = await pinDetachedHead(o, path, holderOf(pinRoot, path));
    }
    if (!branch || !branchCarries(branch, o.cardId)) continue;
    if (real(path) === real(o.dir) || inside(path, o.own)) continue;
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) continue;
    const holder = holderOf(root, path);
    if (holder === ownId) continue;
    if (branch !== o.branch) {
      const n = await dirtyCount(path);
      if (n > 0) {
        // keep leaves every file and the worktree where they are, so it is honoured for a live holder too.
        if (o.dirtyResolution === 'keep') {
          prior ??= { holder, branch };
          continue;
        }
        const live = o.liveHolder?.(holder) ?? null;
        if (!live) {
          if (o.dirtyResolution === 'discard') {
            await git(o.repo, ['worktree', 'remove', '--force', path]);
            continue;
          }
          return {
            error: `${holder} (no longer live) left ${n} uncommitted files in ${path} on branch ${branch} of this card; record keep or discard on the card before ${ownId} can start`,
            dirty: { path, count: n, deadHolder: true, files: await dirtyFiles(path), holder, branch, head: await headOf(path) }
          };
        }
        // discard never touches a live holder's worktree, whole or per file: refuse, and say why and what to record instead.
        if (o.dirtyResolution === 'discard') return { error: `discard was not applied: ${holder} is live, and its worktree is never removed while it runs; ${ownId} would start without ${n} uncommitted files in ${path} on branch ${branch}. Record keep to start without them, or ask ${holder} to commit them`, dirty: { path, count: n, holder, branch, head: await headOf(path), keep: true } };
        return { error: `${holder} left ${n} uncommitted files in ${path} on branch ${branch} of this card; ${o.branch} would start without them, so ask ${holder} to commit them (or move them) before ${ownId} takes the card`, dirty: { path, count: n, holder, branch, head: await headOf(path), keep: true } };
      }
    }
    prior ??= { holder, branch };
  }
  return prior ? { prior } : {};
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
async function moveWorktree(o: CloneRequest, path: string): Promise<boolean> {
  if (existsSync(o.dir)) return false;
  mkdirSync(dirname(o.dir), { recursive: true });
  return await git(o.repo, ['worktree', 'move', path, o.dir]) !== null;
}

/** Moves a free folder of this repo to the card's absent folder, so the card starts in a warm checkout
 *  (the caller then switches it to the card's branch off the base). Free: an agent's `<Repo>-*`
 *  folder (never a sub-worker's or the main checkout) whose holder is this agent or has no live
 *  session, healthy, clean, with no Unity runs queued from it, and whose HEAD is already in the base,
 *  so no unmerged work leaves it. This agent's own come first, then its scratch root's. */
export async function recycleFolder(o: CloneRequest, list: string, repoTop: string): Promise<void> {
  if (!o.base) return;
  const ownId = basename(o.own);
  const prefix = cloneFolder(o.repo, '');
  const ownRoot = o.scratchRoots.find((r) => inside(o.own, r));
  const found: { path: string; holder: string; rank: number }[] = [];
  for (const block of list.split('\n\n')) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path || /^locked/m.test(block) || real(path) === repoTop || !existsSync(path)) continue;
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) continue;
    const segs = relative(real(root), real(path)).split(sep);
    if (segs.length !== 2 || segs[0] === WORKER_TREES || !segs[1].startsWith(prefix)) continue;
    const holder = segs[0];
    if (holder !== ownId && (!o.liveHolder || o.liveHolder(holder) !== null)) continue;
    found.push({ path, holder, rank: holder === ownId ? 0 : root === ownRoot ? 1 : 2 });
  }
  found.sort((a, b) => a.rank - b.rank);
  for (const c of found) {
    if ((o.queuedUnityRuns?.(c.holder, c.path) ?? 0) > 0) continue;
    // Cheapest refusal first, one git run per fact: each run is a fork of the main process, and a repo can hold hundreds of candidates.
    const head = await git(c.path, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (!head || await git(o.repo, ['merge-base', '--is-ancestor', head, headRef(o.base)]) === null) continue;
    const status = await git(c.path, ['status', '--porcelain', '--untracked-files=all']);
    if (status === null || withoutMountLinks(c.path, status.split('\n').filter(Boolean)).length > 0) continue;
    if (await moveWorktree(o, c.path)) return;
  }
}

async function placeCardClone(o: CloneRequest, vanished = false): Promise<{ cwd: string; created?: boolean; parked?: ParkedWork; rescued?: RescuedWork; warnings?: string[] } | CloneRefusal> {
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
    const mine = inside(path, o.own);
    const subs = mine ? await ensureSubmodules(path) : { worktree: path, fixed: [], errors: [], skipped: [] };
    if (!await healthy(path)) return broken(path, subs);
    if (mine) {
      const g = await submoduleGate(path, subs);
      if (g.refusal) return g.refusal;
      warnings.push(...g.warnings);
      // A legacy `<Repo>-<agent>` folder (or any other) holding this card is renamed to the card's
      // folder, unless Unity runs queued from it would be stranded; then it is used where it is.
      const moved = real(path) !== real(o.dir) && (o.queuedUnityRuns?.(basename(o.own), path) ?? 0) === 0 && await moveWorktree(o, path);
      return { cwd: real(moved ? o.dir : path), ...(warnings.length ? { warnings } : {}) };
    }
    const root = o.scratchRoots.find((r) => inside(path, r));
    if (!root) {
      if (real(path) === repoTop) return { error: `branch ${o.branch} is checked out in the main checkout ${path}; switch it off there first` };
      return { error: `branch ${o.branch} is checked out at ${path}, outside the agents' scratch; switch it off there first` };
    }
    const holder = holderOf(root, path);
    const ownId = basename(o.own);
    const live = holder === ownId ? null : o.liveHolder?.(holder) ?? null;
    const card = live?.card;
    const related = !!live && !!card && (card === o.cardId || holdersBranch(o.branch, { ...live, card }));
    // A holder mid-turn on an unrelated card (its at-rest status known) is released like an idle one when its checkout is clean and unqueued.
    const unrelatedTurn = !!live && !!card && !related && live.atRestKnown === true;
    const busyHolder = { holder, path, branch: o.branch };
    if (live && !live.atRest && !unrelatedTurn) return { error: `branch ${o.branch} is checked out at ${path} by ${holder}, which is mid-turn in a live session; it must reach the end of its turn before ${ownId} can take the card`, busyHolder };
    if (related) {
      return { error: `branch ${o.branch} is checked out at ${path} by ${holder}, which has a live session on card ${card}; it must finish before ${ownId} can take the card`, busyHolder };
    }
    const queued = o.queuedUnityRuns?.(holder, path) ?? 0;
    if (queued > 0) return { error: `branch ${o.branch} is checked out at ${path} by ${holder}, which has ${queued} Unity runs queued or running there; they must finish before ${ownId} can take that worktree, and the start is retried on a later wake`, busyHolder };
    const n = await dirtyCount(path);
    if (n > 0) {
      if (!live) {
        if (o.dirtyResolution === 'discard') {
          await git(o.repo, ['worktree', 'remove', '--force', path]);
          break;
        }
        if (o.dirtyResolution === 'keep') {
          // A switch that fails leaves the branch held, so the worktree add below can never succeed: refuse now and say why.
          if ((await git(path, ['switch', '--detach'])) === null) {
            return { error: `branch ${o.branch} is checked out at ${path} by ${holder} (no longer live) with ${n} uncommitted files; the recorded keep could not detach that worktree, so ${ownId} cannot take the branch until it is detached or discarded`, dirty: { path, count: n, deadHolder: true, files: await dirtyFiles(path), holder, branch: o.branch, head: await headOf(path) } };
          }
          break;
        }
        return {
          error: `branch ${o.branch} is checked out at ${path} by ${holder} (no longer live) with ${n} uncommitted files; record keep or discard on the card before ${ownId} can take it`,
          dirty: { path, count: n, deadHolder: true, files: await dirtyFiles(path), holder, branch: o.branch, head: await headOf(path) }
        };
      }
      // keep falls through to the detach below: it moves only HEAD off the branch, at the same commit, so files and index stay.
      if (o.dirtyResolution !== 'keep') {
        const at = { path, count: n, holder, branch: o.branch, head: await headOf(path), keep: true };
        if (o.dirtyResolution === 'discard') return { error: `discard was not applied: ${holder} is live, and its worktree is never removed while it runs; ${path} holds ${n} uncommitted files on ${o.branch}. Record keep to start ${ownId} without them, or ask ${holder} to commit them`, dirty: at };
        return { error: `branch ${o.branch} is checked out at ${path} with ${n} uncommitted files; its owner must commit them before ${ownId} can take the card`, dirty: at };
      }
    }
    // The card's folder moves to its new holder, Library and all; a move git refuses (another
    // filesystem, submodules) falls back to releasing the branch, and the card gets a new worktree.
    // A live holder's session still runs in that folder, so it only gives up the branch.
    if (!live && await moveWorktree(o, path)) break;
    if (await git(path, ['switch', '--detach']) === null) return { error: `could not release branch ${o.branch} from ${path}` };
    break;
  }

  const dir = caseFreeDir(o, list, await git(o.repo, ['config', '--bool', 'core.ignorecase']) === 'true');
  if (dir !== o.dir) return placeCardClone({ ...o, dir });
  if (!existsSync(o.dir)) await recycleFolder(o, list, repoTop);
  if (existsSync(o.dir)) {
    if (!await same(o.dir)) return { error: `${o.dir} exists and is not a worktree of ${o.repo}` };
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
    if (queued > 0) return { error: `${where} is checked out at ${o.dir}, and ${basename(o.own)} has ${queued} Unity runs queued or running there; ${o.branch} cannot take that worktree until they finish, and the start is retried on a later wake` };
    const has = await git(o.repo, ['rev-parse', '--verify', '--quiet', headRef(o.branch)]);
    const start = has ? headRef(o.branch) : await fetchedBase(o.repo, o.base);
    // A switch cut off after the index moved but before HEAD did leaves the target's own files
    // staged under the old branch. Parking them would commit the target's tree onto the old card.
    const finishing = n > 0 && await indexIsTarget(o.dir, start);
    let parked: ParkedWork | undefined;
    if (n > 0 && !finishing) {
      // Only a card branch is parked on: work left on the base or a detached HEAD has no card to own it.
      if (on === 'HEAD' || on === o.base) return dirty(o.dir, n, `${o.dir} is on ${on}, not a card branch it can be parked on, with ${n} uncommitted files; commit them before ${o.branch} can start there`);
      const sha = await parkLeftovers(o.dir, on, n, o.branch);
      if (!sha) return { ...dirty(o.dir, n, `could not park the ${n} uncommitted files in ${o.dir} on ${on} (git commit refused, a hook or identity), so ${o.branch} cannot start there; commit them on ${on} by hand`), hold: true };
      parked = { branch: on, sha, count: n };
    }
    let rescued: RescuedWork | undefined;
    if (on === 'HEAD' && !await git(o.dir, ['for-each-ref', '--count=1', '--contains', 'HEAD', 'refs/heads', 'refs/remotes'])) {
      // Commits on no branch would be lost by the switch: keep them on a branch of their own first.
      const sha = await git(o.dir, ['rev-parse', 'HEAD']);
      const rescue = sha ? `${basename(o.own)}/rescue-${sha.slice(0, RESCUE_SHA_LEN)}` : '';
      if (!sha || await git(o.dir, ['branch', '--force', rescue, sha]) === null) {
        return { error: `${o.dir} has a detached HEAD with commits on no branch and they could not be saved on a rescue branch; put them on a branch before ${o.branch} can start there`, hold: true };
      }
      rescued = { branch: rescue, sha, message: (await git(o.dir, ['log', '-1', '--format=%B', sha])) ?? '' };
    }
    // --no-track: off origin/<base> git would set it as upstream, and a push hook would then
    // send card commits straight to the base unreviewed. --discard-changes only when the index
    // and tree are the target's own, so nothing is lost.
    const force = finishing ? ['--discard-changes'] : [];
    const sw = await gitRun(o.dir, has ? ['switch', ...force, o.branch] : ['switch', ...force, '--no-track', '-c', o.branch, start]);
    if (sw.out === null && !vanished && !existsSync(o.dir)) {
      // The worktree vanished mid-call (scratch cleanup, a racing delete): drop its stale registration and place it afresh once.
      await git(o.repo, ['worktree', 'prune']);
      return placeCardClone(o, true);
    }
    if (sw.out === null) {
      const state = n > 0 && !finishing ? ` (${n} uncommitted files parked: no)` : '';
      return { error: withGit(`could not switch ${o.dir} to ${o.branch} off ${has ? o.branch : start}${state}`, sw.err) };
    }
    return { cwd: real(o.dir), created: !has, ...(parked ? { parked } : {}), ...(rescued ? { rescued } : {}), ...(warnings.length ? { warnings } : {}) };
  }
  mkdirSync(dirname(o.dir), { recursive: true }); // o.dir itself is absent here, so a killed add below may remove it
  const has = await git(o.repo, ['rev-parse', '--verify', '--quiet', headRef(o.branch)]);
  const start = has ? '' : await fetchedBase(o.repo, o.base);
  const added = has
    ? await gitRun(o.repo, ['worktree', 'add', o.dir, o.branch], o.addTimeoutMs)
    : await gitRun(o.repo, ['worktree', 'add', '--no-track', '-b', o.branch, o.dir, start], o.addTimeoutMs);
  // git worktree add leaves submodule folders empty; each gets its own module gitdir here, so an
  // agent never copies one from another worktree whose gitdir a prune later removes.
  const subs = added.out !== null && await same(o.dir) ? await ensureSubmodules(o.dir) : null;
  if (added.out === null && added.killed) {
    // A killed add leaves a registered, half-checked-out tree (still locked as initializing, hence
    // -f -f) and its new branch; the retry would reuse both, so undo what this call made.
    await git(o.repo, ['worktree', 'remove', '-f', '-f', o.dir]);
    if (existsSync(o.dir)) rmSync(o.dir, { recursive: true, force: true });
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
