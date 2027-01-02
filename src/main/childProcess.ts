/** The one way Camp's main process starts a process. A repo an agent can write names programs git runs (filters, hooks,
 *  merge drivers, credential helpers), so any git goes behind the host fence. Same functions as node:child_process. */
import * as cp from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import * as fence from './hostFence';
import { isNetworkUrl, openGitView, readRemotes, remoteIsNetwork, shellQuote, type RepoGit } from './gitView';

export type { ChildProcess, ChildProcessByStdio, ExecFileException, SpawnSyncOptions } from 'node:child_process';
export const fork = cp.fork;

type Env = NodeJS.ProcessEnv;
interface Opts { cwd?: string | URL; env?: Env }
interface Start { file: string; args: string[]; env?: Env; shown?: { from: string; to: string }; close?: () => void }

const SHELLS = new Set(['sh', 'bash', 'dash']);
/** Programs that run the command in their arguments. commandAt reads past systemd-run and these two; the others are fenced whole. */
const PRIORITY = new Set(['nice', 'ionice']);
const LAUNCHERS = new Set(['systemd-run', 'env', 'setsid', 'timeout', 'nohup', 'stdbuf', 'taskset', 'chrt', 'flock', 'xargs', 'sudo']);
const PRIORITY_WITH_VALUE = new Set(['-n', '-c', '--adjustment', '--class', '--classdata']);
const GLOBAL_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const REPO_GLOBALS = /^(-C|--git-dir|--work-tree)$/;
const REMOTE_COMMANDS = new Set(['push', 'fetch', 'ls-remote']);
const CHECKOUT_COMMANDS = new Set(['checkout', 'switch', 'restore', 'reset', 'merge', 'worktree', 'cherry-pick', 'rebase', 'archive', 'stash', 'read-tree', 'checkout-index']);
const REPO_READ_TIMEOUT_MS = 5000;

/** Where the command itself starts, past systemd-run, nice and ionice. The fence goes inside those: systemd-run needs
 *  the user bus the fence hides. */
function commandAt(argv: readonly string[]): number {
  let i = 0;
  for (;;) {
    const name = basename(argv[i] ?? '');
    const end = name === 'systemd-run' ? argv.indexOf('--', i) : -1;
    if (end >= 0) i = end + 1;
    else if (PRIORITY.has(name)) { i++; while (argv[i]?.startsWith('-')) i += PRIORITY_WITH_VALUE.has(argv[i]) ? 2 : 1; }
    else return i;
  }
}

/** The text after a shell's -c, or undefined when it runs a script file or stdin. */
function shellText(args: readonly string[]): string | undefined {
  const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
  return at < 0 ? undefined : args[at + 1] ?? '';
}

function runsGit(file: string, args: readonly string[]): boolean {
  const name = basename(file);
  if (name === 'git') return true;
  if (SHELLS.has(name)) return /\bgit\b/.test(shellText(args) ?? (args.length ? 'git' : ''));
  return LAUNCHERS.has(name) && args.some((a) => basename(a) === 'git' || SHELLS.has(basename(a)));
}

/** A bash script cannot be read here, and fencing all of local-build.sh would hide the running Camp it must not prune.
 *  bash takes functions from its environment, so each git the script and the bash scripts under it run is fenced. */
function gitFunction(o: Opts): Env | undefined {
  const w = fence.fenceHost('git', []);
  if (w.file === 'git') return undefined;
  return { ...(o.env ?? process.env), 'BASH_FUNC_git%%': '() { env -u BASH_FUNC_git%% ' + [w.file, ...w.args].map(shellQuote).join(' ') + ' "$@"\n}' };
}

function subcommandAt(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += GLOBAL_WITH_VALUE.has(args[i]) ? 2 : 1;
  return i;
}

/** The repo folder git will use, from cwd and -C. */
function repoDir(global: readonly string[], cwd: string): string {
  return global.reduce((dir, a, i) => (global[i - 1] === '-C' ? resolve(dir, a) : dir), cwd);
}

/** Read from files, so the usual repo pays no process: git-lfs installs its folder, or the root attributes name it. */
function usesLfs(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    const dot = resolve(d, '.git');
    if (existsSync(dot)) {
      let gitDir = dot;
      try { gitDir = resolve(d, readFileSync(dot, 'utf8').replace(/^gitdir: /, '').trim()); } catch { /* a folder */ }
      try { gitDir = resolve(gitDir, readFileSync(resolve(gitDir, 'commondir'), 'utf8').trim()); } catch { /* the main checkout */ }
      if (existsSync(resolve(gitDir, 'lfs'))) return true;
      try { return readFileSync(resolve(d, '.gitattributes'), 'utf8').includes('filter=lfs'); } catch { return false; }
    }
    if (dirname(d) === d) return false;
  }
}

/** What a git that talks to a server starts as. Lime's login (gh's helper reads the keyring over the session bus, which
 *  the fence hides) is for git alone, so it runs unfenced on a view of the repo with no repo config or hooks. A checkout
 *  that needs files from Git LFS downloads them that way first, then runs behind the fence with no login.
 *  undefined: nothing here needs a login. */
function withLogin(args: string[], fenced: { file: string; args: string[] }, o: Opts): Start | undefined {
  const at = subcommandAt(args);
  const sub = args[at];
  const rest = args.slice(at + 1);
  const words = rest.filter((a) => !a.startsWith('-'));
  // A clone from a server has no repo config yet: only Lime's own names programs.
  if (sub === 'clone') return words.length && isNetworkUrl(words[0]) ? { file: 'git', args } : undefined;
  const remoteCommand = REMOTE_COMMANDS.has(sub);
  if (remoteCommand && /^[./]/.test(words[0] ?? '')) return undefined;
  const env = o.env ?? process.env;
  const cwd = String(o.cwd ?? process.cwd());
  const dir = repoDir(args.slice(0, at), cwd);
  if (!remoteCommand && !(CHECKOUT_COMMANDS.has(sub) && (sub !== 'worktree' || rest[0] === 'add') && usesLfs(dir))) return undefined;
  const git: RepoGit = (a) => {
    const w = fence.fenceHost('git', [...args.slice(0, at), ...a]);
    const r = cp.spawnSync(w.file, w.args, { cwd, env, encoding: 'utf8', timeout: REPO_READ_TIMEOUT_MS });
    return r.status === 0 ? r.stdout : undefined;
  };
  const remotes = readRemotes(git);
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim();
  const usual = remotes.get('branch.' + branch + '.remote') ?? 'origin';
  const remote = (remoteCommand && words[0]) || usual;
  if (!remoteIsNetwork(remotes, remote, sub === 'push')) return undefined;
  const lfs = usesLfs(dir);
  const view = openGitView(git, dir, remotes, env, lfs, (f, a) => fence.fenceHost(f, a));
  if (!view) return undefined;
  if (remoteCommand) {
    const globals = args.slice(0, at).filter((a, i, all) => !REPO_GLOBALS.test(a) && !REPO_GLOBALS.test(all[i - 1] ?? '') && !/^--(git-dir|work-tree)=/.test(a));
    return { file: 'git', args: [...globals, sub, ...rest], env: view.env, close: view.close };
  }
  const q = shellQuote;
  const set = Object.entries(view.env).filter(([k, v]) => v !== undefined && v !== env[k]).map(([k, v]) => k + '=' + q(v!)).join(' ');
  const wanted = words.flatMap((a) => a.split(/\.{2,3}/)).filter(Boolean).map(q).join(' ');
  const download = '(export ' + set + '; set --; for a in ' + wanted + '; do c=$(git rev-parse --verify --quiet "$a^{commit}") && set -- "$@" "$c"; done; ' +
    '[ $# -gt 0 ] || set -- HEAD; git lfs fetch ' + q(remote) + ' "$@") </dev/null >/dev/null 2>&1; exec "$@"';
  return { file: '/bin/sh', args: ['-c', download, 'camp-lfs', fenced.file, ...fenced.args], close: view.close };
}

function start(file: string, args: readonly string[], o: Opts): Start {
  const argv = [file, ...args];
  const at = commandAt(argv);
  const [command, ...rest] = argv.slice(at);
  const asIs = { file, args: [...args] };
  if (command === undefined || !runsGit(command, rest)) return asIs;
  try {
    if (basename(command) === 'systemd-run') throw new Error('systemd-run needs -- before the command');
    if (basename(command) === 'bash' && shellText(rest) === undefined) return { ...asIs, env: gitFunction(o) };
    const fenced = fence.fenceHost(command, rest);
    if (fenced.file === command) return asIs;
    const s = (basename(command) === 'git' && withLogin(rest, fenced, o)) || fenced;
    const [first, ...others] = [...argv.slice(0, at), s.file, ...s.args];
    return { ...s, file: first, args: others, shown: { from: [first, ...others].join(' '), to: argv.join(' ') } };
  } catch (e) {
    // Fails closed: the caller gets the failed run it already handles.
    return { file: '/bin/sh', args: ['-c', 'printf "%s\\n" "$1" >&2; exit 126', 'camp-fence', 'git was not started: ' + (e as Error).message] };
  }
}

/** A fence that fails to start exits 1, which git also uses to say no (merge-base --is-ancestor): report it as 126. */
function fenceFailed(s: Start, status: unknown, stderr: unknown): boolean {
  return !!s.shown && status === 1 && /^(unshare|bwrap): /.test(String(stderr ?? ''));
}

/** The caller's own command in the error, not the fence's script. */
function named<E>(e: E, s: Start, file: string): E {
  if (!s.shown || !(e instanceof Error)) return e;
  const x = e as Error & { cmd?: string; path?: string; code?: unknown; status?: unknown; stderr?: unknown };
  if (fenceFailed(s, x.status, x.stderr)) x.status = 126;
  if (fenceFailed(s, x.code, x.stderr)) x.code = 126;
  const swap = (t: string): string => t.split(s.shown!.from).join(s.shown!.to).split('spawnSync ' + s.file).join('spawnSync ' + file).split('spawn ' + s.file).join('spawn ' + file);
  const was = x.message;
  x.message = swap(was);
  if (x.stack) x.stack = x.stack.split(was).join(x.message);
  if (x.cmd) x.cmd = swap(x.cmd);
  if (x.path === s.file) x.path = file;
  return e;
}

/** Removes the view when the command ends or could not start. */
function closeWith(child: cp.ChildProcess, s: Start): void {
  if (!s.close) return;
  child.once('error', s.close);
  child.once('close', s.close);
}

function split(rest: unknown[]): { args: string[]; opts: Opts & Record<string, unknown>; cb?: (...a: unknown[]) => void } {
  const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
  const after = Array.isArray(rest[0]) || rest[0] == null ? rest.slice(1) : rest;
  const cb = after.find((a) => typeof a === 'function') as ((...a: unknown[]) => void) | undefined;
  return { args, opts: (after.find((a) => a && typeof a === 'object') ?? {}) as Opts & Record<string, unknown>, cb };
}

export const spawn = ((file: string, ...rest: unknown[]) => {
  const { args, opts } = split(rest);
  const s = start(file, args, opts);
  const child = cp.spawn(s.file, s.args, { ...opts, ...(s.env ? { env: s.env } : {}) });
  child.prependListener('error', (e) => { named(e, s, file); });
  closeWith(child, s);
  return child;
}) as typeof cp.spawn;

export const spawnSync = ((file: string, ...rest: unknown[]) => {
  const { args, opts } = split(rest);
  const s = start(file, args, opts);
  const r = cp.spawnSync(s.file, s.args, { ...opts, ...(s.env ? { env: s.env } : {}) });
  s.close?.();
  if (r.error) named(r.error, s, file);
  if (fenceFailed(s, r.status, r.stderr)) r.status = 126;
  return r;
}) as typeof cp.spawnSync;

export const execFileSync = ((file: string, ...rest: unknown[]) => {
  const { args, opts } = split(rest);
  const s = start(file, args, opts);
  try { return cp.execFileSync(s.file, s.args, { ...opts, ...(s.env ? { env: s.env } : {}) }); } catch (e) { throw named(e, s, file); } finally { s.close?.(); }
}) as typeof cp.execFileSync;

export const execFile = ((file: string, ...rest: unknown[]) => {
  const { args, opts, cb } = split(rest);
  const s = start(file, args, opts);
  const child = cp.execFile(s.file, s.args, { ...opts, ...(s.env ? { env: s.env } : {}) }, cb && ((e, out, err) => cb(e && named(Object.assign(e, { stderr: e.stderr ?? err }), s, file), out, err)));
  closeWith(child, s);
  return child;
}) as typeof cp.execFile;
Object.defineProperty(execFile, promisify.custom, { value: (file: string, ...rest: unknown[]) => {
  const { args, opts } = split(rest);
  const s = start(file, args, opts);
  const p = promisify(cp.execFile)(s.file, s.args, { ...opts, ...(s.env ? { env: s.env } : {}) });
  closeWith(p.child, s);
  return Object.assign(p.catch((e: unknown) => { throw named(e, s, file); }), { child: p.child });
} });
