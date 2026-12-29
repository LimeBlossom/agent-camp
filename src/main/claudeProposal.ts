/**
 * A worker's proposed change to the claude-config repo (~/.claude), from its copy to the live folder.
 * The jail keeps ~/.claude read-only, and systemd runs code from it outside the jail, so the worker
 * edits a clone in its own scratch folder. Main builds one commit from the named files (on no branch),
 * the reviewer reads that commit, and main fast-forwards the live repo to it after the accept when every
 * file is in a folder open to workers. Any other change goes to Lime after the accept (claudeConfigApply.ts).
 * No git runs inside the worker's clone: its .git/config is the worker's to write.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { removeTreeSync } from './removeTree';
import { campTempDir } from './campTempDir';

export const DEFAULT_CLAUDE_WRITABLE_DIRS: readonly string[] = ['bin/daily-review'];

/** Path segments no listed folder may be or sit in: the config and code that unjailed sessions load, and secrets. */
const DENIED = /^(hooks|rules|skills|agents|commands|plugins|memory|\.git|settings.*|.*credentials.*|claude\.md|.*\.env)$/i;

const GIT_TIMEOUT_MS = 60_000;
/** The folder holds scripts and prompts; anything larger is a mistake. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Another session committing at the same moment moves HEAD; the landing starts over this often. */
const LAND_TRIES = 3;

export interface ClaudeWritable { dirs: string[]; refused: Array<{ entry: string; why: string }> }

/** What finish_card carries: the worker's clone, the ~/.claude commit it was cloned at, and the files it changed. */
export interface ClaudeChangeArg { dir: string; base: string; paths: string[]; /** finish_card listed every changed file itself. */ byDefault?: boolean }

/** One file of a change; `to` is its "mode sha" after it, '' when the change deletes it. */
export interface ClaudeFile { path: string; to: string }

/** 'review': the reviewer's accept lands it (every file is in claudeWritableDirs). 'lime': Lime is asked after the accept. */
export type ClaudeRoute = 'review' | 'lime';

/** A change before its commit is made: `tree` on `base`. */
export interface ClaudePlan { route: ClaudeRoute; base: string; tree: string; files: ClaudeFile[] }

/** The proposal kept on the card. `head` is the exact commit the reviewer reads and main applies. */
export interface ClaudeChange {
  base: string;
  head: string;
  paths: string[];
  /** Digest of the named files' content: the same files on a newer base are the same work (sentBackWork.ts). */
  files: string;
  /** The send-back mark when the last done carrying it was taken; another mark now means an earlier cycle's patch. */
  mark?: string;
  /** Unset on a change from before Lime's route existed: it lands on the accept. */
  route?: ClaudeRoute;
  /** The send-back mark when a done brought the change: another mark now means it was sent back as it is. */
  proposed?: string;
  /** Set by the accept of `head`: the send-back mark then, and whether the card already merged nothing. */
  accepted?: { mark: string; noMerge?: true };
  /** The live commit that carries it. */
  landed?: string;
  /** Why it was not applied. On the 'lime' route the card stays open for new files, unless it was 'dropped' with its card. */
  failed?: string;
  /** Lime's no, as told to the worker. */
  declined?: string;
}

const real = (p: string): string | null => {
  try { return realpathSync(p); } catch { return null; }
};

const within = (child: string, parent: string): boolean => {
  const r = relative(parent, child);
  return r !== '' && r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

function refusal(entry: unknown, root: string): string | { dir: string | null } {
  if (typeof entry !== 'string' || !entry.trim()) return 'not a folder name';
  if (isAbsolute(entry) || entry.startsWith('~')) return 'must be relative to ~/.claude';
  const parts = entry.split(/[\\/]+/).filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.')) return '"." and ".." are not allowed';
  const denied = parts.find((p) => DENIED.test(p));
  if (denied) return `${denied} is never open to workers`;
  const dir = real(join(root, ...parts));
  // A folder that does not exist yet grants nothing; it is not an error.
  if (!dir) return { dir: null };
  if (!within(dir, root)) return 'leads outside ~/.claude';
  const hit = relative(root, dir).split(sep).find((p) => DENIED.test(p));
  if (hit) return `leads into ${hit}, which is never open to workers`;
  return { dir };
}

/** The real folders under `configDir` that `list` (config claudeWritableDirs) opens to proposals, and each refused entry. */
export function claudeWritable(configDir: string, list: unknown = DEFAULT_CLAUDE_WRITABLE_DIRS): ClaudeWritable {
  const out: ClaudeWritable = { dirs: [], refused: [] };
  const entries = list ?? DEFAULT_CLAUDE_WRITABLE_DIRS;
  if (!Array.isArray(entries)) return { dirs: [], refused: [{ entry: String(entries), why: 'the setting is not a list' }] };
  const root = real(configDir);
  if (!root) return out;
  for (const entry of entries) {
    const r = refusal(entry, root);
    if (typeof r === 'string') out.refused.push({ entry: String(entry), why: r });
    else if (r.dir) out.dirs.push(r.dir);
  }
  return out;
}

/** Why a finish_card claudeChange has the wrong shape, or null. */
export function claudeChangeShapeError(v: unknown): string | null {
  const c = v as Partial<ClaudeChangeArg> | null;
  if (!c || typeof c !== 'object' || Array.isArray(c) || !Array.isArray(c.paths) || c.paths.some((p) => typeof p !== 'string' || !p)) {
    return 'claudeChange must be {dir, base, paths}: paths lists files relative to ~/.claude ([] withdraws an earlier change)';
  }
  if (!c.paths.length) return null;
  if (typeof c.dir !== 'string' || !isAbsolute(c.dir)) return 'claudeChange.dir must be the full path of your clone of ~/.claude';
  if (typeof c.base !== 'string' || !/^[0-9a-f]{40}$/.test(c.base)) return 'claudeChange.base must be the full SHA of the ~/.claude commit you cloned';
  return null;
}

interface GitResult { ok: boolean; out: string; err: string }

function git(root: string, args: string[], o: { input?: Buffer; env?: Record<string, string> } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', root, '--literal-pathspecs', ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...o.env } },
      (e, stdout, stderr) => resolve({ ok: !e, out: stdout.trim(), err: (stderr || stdout || e?.message || '').trim() }));
    child.stdin?.on('error', () => { /* git exited before reading its input: its exit code says why */ });
    child.stdin?.end(o.input);
  });
}

async function must(root: string, args: string[], o: Parameters<typeof git>[2] = {}): Promise<string> {
  const r = await git(root, args, o);
  if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
  return r.out;
}

/** One file of the worker's clone, or null when it was deleted. The worker is live, so the checks run on the open file. */
function readCopy(dir: string, path: string): { mode: string; data: Buffer } | null {
  const full = join(dir, path);
  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new Error(`${path} cannot be read from the clone (${code === 'ELOOP' ? 'it is a symlink' : code})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a file; name each file`);
    if (readlinkSync(`/proc/self/fd/${fd}`) !== full) throw new Error(`${path} leads outside the clone`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than ${MAX_FILE_BYTES} bytes`);
    return { mode: st.mode & constants.S_IXUSR ? '100755' : '100644', data: readFileSync(fd) };
  } finally { closeSync(fd); }
}

export const refName = (cardId: string): string => `refs/camp/claude/${cardId.replace(/[^\w-]/g, '_')}`;

/** The tree of `from` with `edit` applied, built in an index of its own: the live index may hold another session's work. */
async function buildTree(root: string, from: string, edit: (env: Record<string, string>) => Promise<void>): Promise<string> {
  const tmp = campTempDir('claude-index');
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') };
    await must(root, ['read-tree', from], { env });
    await edit(env);
    return await must(root, ['write-tree'], { env });
  } finally { removeTreeSync(tmp); }
}

const setEntry = (root: string, env: Record<string, string>, path: string, entry: { mode: string; sha: string } | null): Promise<string> =>
  must(root, entry ? ['update-index', '--add', '--cacheinfo', `${entry.mode},${entry.sha},${path}`] : ['update-index', '--force-remove', '--', path], { env });

async function entryAt(root: string, rev: string, path: string): Promise<{ mode: string; sha: string } | null> {
  const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(await must(root, ['ls-tree', rev, '--', path]));
  return m ? { mode: m[1], sha: m[2] } : null;
}

/** What ls-tree prints for a folder. */
const TREE_MODE = '040000';

const same = (a: { mode: string; sha: string } | null, b: { mode: string; sha: string } | null): boolean => a?.mode === b?.mode && a?.sha === b?.sha;

/** A named path in git's spelling. */
function claudePath(named: string): string {
  const p = posix.normalize(named);
  if (isAbsolute(p) || p.endsWith('/') || p.split('/').some((s) => s === '..' || s.toLowerCase() === '.git')) throw new Error(`${named} is not a file in ~/.claude`);
  return p;
}

const isOpenPath = (root: string, dirs: string[], p: string): boolean => dirs.some((d) => within(join(root, p), d));

/** A named path inside an open folder. */
function openPath(root: string, dirs: string[], named: string): string {
  const p = claudePath(named);
  if (!isOpenPath(root, dirs, p)) throw new Error(`${named} is not in a ~/.claude folder open to workers (${dirs.map((d) => relative(root, d)).join(', ') || 'none is'})`);
  return p;
}

/** The commit a reviewer reads: `change.paths` as they are in the worker's clone, on top of `change.base`. Throws the reason it cannot be made. */
export async function proposeClaudeChange(o: { configDir: string; dirs: string[]; scratch: string; change: ClaudeChangeArg; cardId: string; title: string; prior?: ClaudeChange; /** Throws why the change cannot go on, before anything is kept. */ check: (plan: ClaudePlan) => void }): Promise<ClaudeChange> {
  const root = real(o.configDir);
  const scratch = real(o.scratch);
  const dir = real(o.change.dir);
  if (!root) throw new Error('~/.claude does not exist');
  if (!dir || !scratch || !within(dir, scratch)) throw new Error('claudeChange.dir is not a folder in your scratch folder');
  const { base } = o.change;
  if (!(await git(root, ['merge-base', '--is-ancestor', base, 'HEAD'])).ok) throw new Error(`base ${base.slice(0, 9)} is not a commit of the live ~/.claude branch`);
  const paths = [...new Set(o.change.paths.map(claudePath))].sort();
  const route: ClaudeRoute = paths.every((p) => isOpenPath(root, o.dirs, p)) ? 'review' : 'lime';
  const files: ClaudeFile[] = [];
  const digest = createHash('sha256');
  const tree = await buildTree(root, base, async (env) => {
    for (const p of paths) {
      const file = readCopy(dir, p);
      const was = await entryAt(root, base, p);
      if (was?.mode === TREE_MODE) throw new Error(`${p} is a folder in the base commit; name each file`);
      const now = file && { mode: file.mode, sha: await must(root, ['hash-object', '-w', '--stdin', '--path', p], { input: file.data }) };
      if (same(was, now)) throw new Error(`${p} ${now ? 'is unchanged' : 'does not exist'}`);
      await setEntry(root, env, p, now);
      files.push({ path: p, to: now ? `${now.mode} ${now.sha}` : '' });
      digest.update(`${p}\0${now ? `${now.mode} ${now.sha}` : 'deleted'}\0`);
    }
  });
  o.check({ route, base, tree, files });
  // The same files sent again stay the commit the reviewer already has.
  if (o.prior?.base === base && o.prior.route === route && (await git(root, ['rev-parse', `${o.prior.head}^{tree}`])).out === tree) return o.prior;
  const head = await must(root, ['commit-tree', tree, '-p', base, '-m', `${o.title}\n\nCard: ${o.cardId}`]);
  // Keeps the commit from git's cleanup until the card closes.
  await must(root, ['update-ref', refName(o.cardId), head]);
  return { base, head, paths, files: digest.digest('hex'), route };
}

/** Deletes the refs of ended changes, each only while it still names that change's commit. */
export function dropClaudeRefs(configDir: string, ended: ReadonlyArray<{ id: string; head: string }>): void {
  for (const { id, head } of ended) spawnSync('git', ['-C', configDir, 'update-ref', '-d', refName(id), head], { timeout: GIT_TIMEOUT_MS });
}

export async function dropClaudeRef(configDir: string, cardId: string): Promise<void> {
  await git(configDir, ['update-ref', '-d', refName(cardId)]);
}

export type ClaudeLanding = { sha: string; pushError?: string } | { why: string };

/** Puts the reviewed commit live and pushes it. The live folder is untouched whenever the answer is {why}. */
export async function landClaudeChange(o: { configDir: string; dirs: string[]; change: ClaudeChange }): Promise<ClaudeLanding> {
  const root = real(o.configDir);
  if (!root) return { why: '~/.claude does not exist' };
  const { base, head, paths } = o.change;
  try {
    for (const p of paths) openPath(root, o.dirs, p);
    const branch = await must(root, ['symbolic-ref', '--short', 'HEAD']);
    const remote = await must(root, ['config', `branch.${branch}.remote`]);
    const target = await must(root, ['config', `branch.${branch}.merge`]);
    await must(root, ['fetch', '--quiet', remote]);
    if ((await must(root, ['rev-list', '--count', 'HEAD..@{upstream}'])) !== '0') return { why: `${remote} has commits the live ${branch} does not` };
    const reviewed = new Map<string, { mode: string; sha: string } | null>();
    for (const p of paths) reviewed.set(p, await entryAt(root, head, p));
    let sha = '';
    for (let tries = 1; !sha; tries++) {
      const live = await must(root, ['rev-parse', 'HEAD']);
      if (await holds(root, live, reviewed)) { sha = live; break; }
      const moved = await liveMoved(root, base, live, paths);
      if (moved) return { why: moved };
      const next = live === base ? head : await onTop(root, live, head, reviewed);
      const ff = await git(root, ['merge', '--ff-only', '--no-autostash', '--quiet', next]);
      if (ff.ok) sha = next;
      else if (tries >= LAND_TRIES || (await must(root, ['rev-parse', 'HEAD'])) === live) return { why: ff.err };
    }
    const push = await git(root, ['push', '--quiet', remote, `${sha}:${target}`]);
    return push.ok ? { sha } : { sha, pushError: push.err };
  } catch (e) { return { why: e instanceof Error ? e.message : String(e) }; }
}

async function holds(root: string, rev: string, reviewed: Map<string, { mode: string; sha: string } | null>): Promise<boolean> {
  for (const [p, entry] of reviewed) if (!same(await entryAt(root, rev, p), entry)) return false;
  return true;
}

/** Why a named live file is no longer the one the worker copied, or null. */
async function liveMoved(root: string, base: string, live: string, paths: string[]): Promise<string | null> {
  for (const p of paths) {
    const was = await entryAt(root, base, p);
    if (!same(was, await entryAt(root, live, p))) return `${p} has a newer commit in the live folder`;
    const parent = real(dirname(join(root, p)));
    if (parent && parent !== dirname(join(root, p))) return `${p} sits behind a symlink in the live folder`;
    if (was) {
      for (const cached of [[], ['--cached']]) if (!(await git(root, ['diff', '--quiet', ...cached, 'HEAD', '--', p])).ok) return `${p} has uncommitted edits in the live folder`;
    } else if (lstatSync(join(root, p), { throwIfNoEntry: false }) || (await must(root, ['ls-files', '--', p]))) return `${p} already exists in the live folder`;
  }
  return null;
}

/** The reviewed files on a live branch that has moved on in other files. */
async function onTop(root: string, live: string, head: string, reviewed: Map<string, { mode: string; sha: string } | null>): Promise<string> {
  const tree = await buildTree(root, live, async (env) => { for (const [p, entry] of reviewed) await setEntry(root, env, p, entry); });
  return must(root, ['commit-tree', tree, '-p', live, '-m', await must(root, ['log', '-1', '--format=%B', head]), '-m', `Reviewed as ${head}`]);
}
