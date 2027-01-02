/** A git folder made for one command that needs Lime's login: the repo's own objects and refs, but none of its config or
 *  hooks. git started on it runs no program an agent wrote, so it can run outside the host fence with Lime's own helper,
 *  and the login never reaches a process a repo names. The folder is kept where the fence hides it: a fenced hook that
 *  could write here would choose what the unfenced git runs. The layout is git's contrib/git-new-workdir, less config and hooks. */
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fenceHides } from './hostFence';
import { removeTreeSync } from './removeTree';

type Env = NodeJS.ProcessEnv;
/** Runs git in the repo behind the fence; undefined when it fails. */
export type RepoGit = (args: string[]) => string | undefined;

/** Read from the repo's config. None of these names a program. */
const CARRIED = '^(remote\\..*\\.(url|pushurl|fetch|push|tagopt|prune|prunetags|mirror|promisor|partialclonefilter|lfsurl|lfspushurl)|branch\\..*\\.(remote|pushremote|merge)|push\\.(default|followtags)|remote\\.pushdefault|lfs\\.(url|pushurl)|extensions\\.objectformat)$';
/** gc from a view would miss what only the real folder names. A submodule has its own config, so git must not enter one. */
const FIXED: [string, string][] = [
  ['gc.auto', '0'], ['maintenance.auto', 'false'], ['core.logAllRefUpdates', 'true'],
  ['submodule.recurse', 'false'], ['fetch.recurseSubmodules', 'false'], ['push.recurseSubmodules', 'no']
];

const VIEW_PREFIX = 'camp-git-view-';

export const isNetworkUrl = (url: string): boolean => /^(https?|ssh|git):\/\//.test(url) || /^[^/:]+:(?!:|\/\/)/.test(url);
export const shellQuote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

export interface RepoRemotes { config: [string, string][]; get(key: string): string | undefined }

export function readRemotes(git: RepoGit): RepoRemotes {
  const config = (git(['config', '--local', '--includes', '-z', '--get-regexp', CARRIED]) ?? '').split('\0').filter(Boolean).map((entry): [string, string] => {
    const at = entry.indexOf('\n');
    return at < 0 ? [entry, 'true'] : [entry.slice(0, at), entry.slice(at + 1)];
  });
  return { config, get: (key) => config.filter(([k]) => k === key).pop()?.[1] };
}

/** Every address git would use for this remote is on the network; a path or an unknown name is not. */
export function remoteIsNetwork(remotes: RepoRemotes, remote: string, push: boolean): boolean {
  if (isNetworkUrl(remote)) return true;
  const of = (field: string): string[] => remotes.config.filter(([k]) => k === 'remote.' + remote + '.' + field).map(([, v]) => v);
  const pushUrls = push ? of('pushurl') : [];
  const urls = pushUrls.length ? pushUrls : of('url');
  return urls.length > 0 && urls.every(isNetworkUrl);
}

export interface GitView { env: Env; close(): void }

/** The user's runtime folder, by the name the fence covers. No such folder means no view: git is then not started. */
function hiddenParent(): string {
  for (const dir of [process.env.XDG_RUNTIME_DIR, '/run/user/' + process.getuid?.()]) {
    if (!dir || !existsSync(dir)) continue;
    const real = realpathSync(dir);
    if (fenceHides(join(real, VIEW_PREFIX))) return real;
  }
  throw new Error('no runtime folder that the host fence hides, for a git that uses the login');
}

/** fence wraps a command for the repo's own pre-push hook, which still runs, behind the fence and without a login. */
export function openGitView(git: RepoGit, dir: string, remotes: RepoRemotes, env: Env, lfs: boolean, fence: (file: string, args: string[]) => { file: string; args: string[] }): GitView | undefined {
  const paths = git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--git-path', 'hooks/pre-push'])?.split('\n');
  if (!paths || paths.length < 3) return undefined;
  const [gitDir, common, hook] = paths;
  const top = git(['rev-parse', '--show-toplevel'])?.trim();
  const view = mkdtempSync(join(hiddenParent(), VIEW_PREFIX));
  const close = (): void => removeTreeSync(view);
  try {
    if (lfs) mkdirSync(join(common, 'lfs'), { recursive: true });
    for (const name of ['objects', 'refs', 'logs', 'shallow', 'lfs']) if (existsSync(join(common, name))) symlinkSync(join(common, name), join(view, name));
    // These two may not exist yet; git then creates them where the link points.
    symlinkSync(join(common, 'packed-refs'), join(view, 'packed-refs'));
    symlinkSync(join(gitDir, 'FETCH_HEAD'), join(view, 'FETCH_HEAD'));
    writeFileSync(join(view, 'HEAD'), readFileSync(join(gitDir, 'HEAD')));
    // git refuses to fetch into a branch another worktree has out, so the view names them all, the main checkout too.
    const trees = join(view, 'worktrees');
    mkdirSync(trees);
    if (existsSync(join(common, 'worktrees'))) for (const name of readdirSync(join(common, 'worktrees'))) symlinkSync(join(common, 'worktrees', name), join(trees, name));
    if (gitDir !== common) {
      const main = mkdtempSync(join(trees, 'main-'));
      writeFileSync(join(main, 'gitdir'), common + '\n');
      writeFileSync(join(main, 'HEAD'), readFileSync(join(common, 'HEAD')));
    }
    const format = remotes.get('extensions.objectformat');
    writeFileSync(join(view, 'config'), '[core]\n\trepositoryformatversion = ' + (format ? 1 : 0) + '\n\tbare = false\n' + (format === 'sha256' ? '[extensions]\n\tobjectformat = sha256\n' : ''));
    const hooks = join(view, 'hooks');
    mkdirSync(hooks);
    const out: Env = { ...env, GIT_DIR: view };
    for (const k of ['GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete out[k];
    if (top) out.GIT_WORK_TREE = resolve(dir, top);
    let n = Number(out.GIT_CONFIG_COUNT) || 0;
    for (const [key, value] of [...remotes.config.filter(([k]) => !k.startsWith('extensions.')), ...FIXED, ['core.hooksPath', hooks]]) {
      out['GIT_CONFIG_KEY_' + n] = key;
      out['GIT_CONFIG_VALUE_' + n] = value;
      out.GIT_CONFIG_COUNT = String(++n);
    }
    // The repo's hook gets none of this: it would name the folder.
    const unset = Object.keys(out).filter((k) => /^GIT_(DIR|WORK_TREE|CONFIG_(COUNT|KEY_\d+|VALUE_\d+))$/.test(k)).map((k) => '-u ' + k).join(' ');
    let runs = '';
    try {
      accessSync(hook, constants.X_OK);
      const w = fence(hook, []);
      runs = 'printf %s "$refs" | (cd ' + shellQuote(top || gitDir) + ' && exec env ' + unset + ' GIT_LFS_SKIP_PUSH=1 ' + [w.file, ...w.args].map(shellQuote).join(' ') + ' "$@") || exit 1\n';
    } catch (e) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    if (lfs) runs += 'printf %s "$refs" | git lfs pre-push "$@" || exit 1\n';
    if (runs) {
      writeFileSync(join(hooks, 'pre-push'), '#!/bin/sh\nrefs=$(cat; echo x)\nrefs=${refs%x}\n' + runs, { mode: 0o755 });
      // git skips a hook it may not execute (a noexec mount), and the repo's check with it.
      accessSync(join(hooks, 'pre-push'), constants.X_OK);
    }
    return { env: out, close };
  } catch (e) { close(); throw e; }
}
