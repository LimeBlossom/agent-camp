import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
/** Every clone and fetch here reads the main checkout's module store on disk, never a URL. */
const CLONE_TIMEOUT_MS = 300_000;
const GITLINK_MODE = '160000';

async function git(cwd: string, args: string[]): Promise<{ ok: true; out: string } | { ok: false; err: string }> {
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const { stdout } = await run('git', args, { cwd, env, timeout: CLONE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, out: String(stdout).trim() };
  } catch (e) {
    const x = e as { stderr?: unknown; message?: string };
    return { ok: false, err: String(x.stderr ?? '').trim() || x.message || 'git failed' };
  }
}

export interface SubmoduleFix { path: string; action: 'initialised' | 'repaired'; from: string }
/** `skipped`: submodules the main checkout has not initialised, left uninitialised here too. */
export interface SubmoduleReport { worktree: string; fixed: SubmoduleFix[]; errors: string[]; skipped: string[] }

/** A relative path as git writes it into `.git` files and `core.worktree`: forward slashes. */
const gitPath = (rel: string): string => isAbsolute(rel) ? rel : rel.split('\\').join('/');

const realpathOr = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** The gitdir a submodule's `.git` file names, absolute; null when it is not a `gitdir:` file. */
function linkedGitDir(sub: string): string | null {
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(sub, '.git'), 'utf8'));
    return m ? resolve(sub, m[1]) : null;
  } catch { return null; }
}

/** Submodule paths and URLs from the worktree's own `.gitmodules`, with the commit its index pins. */
async function submodulesOf(wt: string): Promise<{ name: string; path: string; url: string; sha: string }[]> {
  if (!existsSync(join(wt, '.gitmodules'))) return [];
  const cfg = await git(wt, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.(path|url)$']);
  if (!cfg.ok) return [];
  const byName = new Map<string, { path?: string; url?: string }>();
  for (const line of cfg.out.split('\n')) {
    const m = /^submodule\.(.+)\.(path|url) (.+)$/.exec(line);
    if (!m) continue;
    const e = byName.get(m[1]) ?? {};
    e[m[2] as 'path' | 'url'] = m[3];
    byName.set(m[1], e);
  }
  const out: { name: string; path: string; url: string; sha: string }[] = [];
  for (const [name, e] of byName) {
    if (!e.path || !e.url) continue;
    const staged = await git(wt, ['ls-files', '-s', '--', e.path]);
    const m = staged.ok ? new RegExp(`^${GITLINK_MODE} ([0-9a-f]{40,64}) `).exec(staged.out) : null;
    if (m) out.push({ name, path: e.path, url: e.url, sha: m[1] });
  }
  return out;
}

/** Whether the submodule checkout at `sub` is usable: its own repo, rooted at itself. */
async function sound(sub: string): Promise<boolean> {
  if (!existsSync(join(sub, '.git'))) return false;
  const top = await git(sub, ['rev-parse', '--show-toplevel']);
  return top.ok && resolve(top.out) === resolve(sub);
}

/** Gives every submodule of worktree `wt` its own module gitdir under the worktree's gitdir
 *  (`.git/worktrees/<name>/modules/<path>`), as `git submodule update --init` would, but
 *  cloned from the main checkout's module store, so it works offline: a submodule the main
 *  checkout has not initialised is skipped (never cloned from its URL, which may need a
 *  network the worker jail lacks and would stall the spawn). A submodule whose `.git` file points at a missing gitdir (a folder copied
 *  from another worktree that was since pruned) is relinked in place: its files are kept,
 *  only the index is reset to the pinned commit. A sound submodule or a submodule with a
 *  real `.git` folder is left alone. Never deletes anything. */
export async function ensureSubmodules(wtGiven: string): Promise<SubmoduleReport> {
  // git writes the real path into the module gitdirs and core.worktree; a symlinked spelling of the
  // worktree would make the relative links computed here resolve from the wrong place.
  const wt = realpathOr(wtGiven);
  const report: SubmoduleReport = { worktree: wt, fixed: [], errors: [], skipped: [] };
  const subs = await submodulesOf(wt);
  if (!subs.length) return report;
  const own = await git(wt, ['rev-parse', '--absolute-git-dir']);
  const common = await git(wt, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!own.ok || !common.ok) { report.errors.push(`${wt}: not a git worktree`); return report; }
  for (const s of subs) {
    const sub = join(wt, s.path);
    if (await sound(sub)) continue;
    const hasLink = existsSync(join(sub, '.git'));
    const target = hasLink ? linkedGitDir(sub) : null;
    if (hasLink && !target) continue; // a real .git folder or an unreadable file: not ours to touch
    if (target && existsSync(target)) { report.errors.push(`${s.path}: .git points at ${target}, which exists but does not open`); continue; }
    const empty = !existsSync(sub) || readdirSync(sub).length === 0;
    const moduleDir = join(own.out, 'modules', s.path);
    // git names a module store by the submodule's name; older stores used its path.
    const mainStore = [s.name, s.path].map((n) => join(common.out, 'modules', n))
      .find((d) => existsSync(join(d, 'HEAD')) && resolve(d) !== resolve(moduleDir)) ?? '';
    let from = existsSync(join(moduleDir, 'HEAD')) ? moduleDir : '';
    if (!from) {
      if (!mainStore) {
        if (target) report.errors.push(`${s.path}: .git points at missing ${target} and the main checkout has no module store to relink it from (run git submodule update --init ${s.path} in the main checkout)`);
        else report.skipped.push(s.path);
        continue;
      }
      const cloned = await git(wt, ['clone', '--quiet', '--bare', mainStore, moduleDir]);
      if (!cloned.ok) { report.errors.push(`${s.path}: clone from ${mainStore} failed: ${cloned.err}`); continue; }
      from = mainStore;
    }
    const gd = ['--git-dir', moduleDir];
    if (!(await git(wt, [...gd, 'cat-file', '-e', `${s.sha}^{commit}`])).ok) {
      const fetched = mainStore ? await git(wt, [...gd, 'fetch', '--quiet', mainStore, s.sha]) : { ok: false as const, err: 'no module store in the main checkout' };
      if (!fetched.ok) { report.errors.push(`${s.path}: pinned commit ${s.sha.slice(0, 8)} is not in ${from} or the main checkout's module store (run git submodule update in the main checkout): ${fetched.err}`); continue; }
    }
    const steps: string[][] = [
      [...gd, 'config', 'core.bare', 'false'],
      [...gd, 'config', 'core.worktree', gitPath(relative(moduleDir, sub))],
      [...gd, 'config', 'remote.origin.url', s.url],
      [...gd, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      [...gd, 'update-ref', '--no-deref', 'HEAD', s.sha]
    ];
    let failed = '';
    for (const a of steps) { const r = await git(wt, a); if (!r.ok) { failed = r.err; break; } }
    if (failed) { report.errors.push(`${s.path}: ${failed}`); continue; }
    if (!existsSync(sub)) await git(wt, ['checkout', '--', s.path]);
    writeFileSync(join(sub, '.git'), `gitdir: ${gitPath(relative(sub, moduleDir))}\n`);
    // An empty folder gets the pinned files; a populated one keeps its files and only its index moves.
    const fill = await git(sub, empty ? ['reset', '--hard', '--quiet'] : ['reset', '--quiet']);
    if (!fill.ok) { report.errors.push(`${s.path}: ${fill.err}`); continue; }
    report.fixed.push({ path: s.path, action: target ? 'repaired' : 'initialised', from });
    const nested = await ensureSubmodules(sub);
    report.fixed.push(...nested.fixed.map((f) => ({ ...f, path: `${s.path}/${f.path}` })));
    report.errors.push(...nested.errors.map((e) => `${s.path}/${e}`));
    report.skipped.push(...nested.skipped.map((p) => `${s.path}/${p}`));
  }
  return report;
}

/** Usable: its own repo, HEAD at the commit the worktree pins, and files checked out (not just `.git`). */
async function usable(sub: string, sha: string): Promise<boolean> {
  if (!(await sound(sub))) return false;
  const head = await git(sub, ['rev-parse', 'HEAD']);
  if (!head.ok || head.out !== sha) return false;
  try { return readdirSync(sub).some((n) => n !== '.git'); } catch { return false; }
}

/** Which errors from `ensureSubmodules` still leave a submodule unusable (blocking) and which are for a
 *  submodule that is usable now (warnings). Usable means HEAD equals the pinned commit and the tree is
 *  populated; an error naming no known submodule (a nested one included) blocks. */
export async function submoduleVerdict(wt: string, r: SubmoduleReport): Promise<{ blocking: string[]; warnings: string[] }> {
  const blocking: string[] = [];
  const warnings: string[] = [];
  const subs = await submodulesOf(wt);
  for (const e of r.errors) {
    const m = /^(.+?): /.exec(e);
    const entry = m ? subs.find((s) => s.path === m[1]) : undefined;
    if (!entry || !(await usable(join(wt, entry.path), entry.sha))) blocking.push(e); else warnings.push(e);
  }
  return { blocking, warnings };
}

/** The doctor: `ensureSubmodules` over every worktree of `repo` (the main checkout included, or
 *  only those inside `under`), returning only the worktrees it fixed or could not fix. */
export async function repairRepoSubmodules(repo: string, under?: string): Promise<SubmoduleReport[]> {
  const list = await git(repo, ['worktree', 'list', '--porcelain']);
  if (!list.ok) return [{ worktree: repo, fixed: [], errors: [`git worktree list failed: ${list.err}`], skipped: [] }];
  const out: SubmoduleReport[] = [];
  for (const block of list.out.split('\n\n')) {
    const wt = /^worktree (.+)$/m.exec(block)?.[1];
    if (!wt || /^bare$/m.test(block) || !existsSync(wt)) continue;
    if (under && !(resolve(wt) + sep).startsWith(resolve(under) + sep)) continue;
    const r = await ensureSubmodules(wt);
    if (r.fixed.length || r.errors.length) out.push(r);
  }
  return out;
}
