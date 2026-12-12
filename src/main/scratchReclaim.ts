/**
 * The scheduled half of the leftover scan: removes finished agent worktrees, reclaims
 * idle Unity caches, and moves idle non-git scratch to a dated holding folder before a
 * later run deletes it. `.hive-scratch` has no backup, so every rule here keeps a thing
 * when in doubt, and only acts under the scratch root.
 */

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { SAFE_QUIET_MS, auditWorktree, realLeftoverDeps, type Leftover, type LeftoverDeps } from './leftovers';
import { agentsWithCwdUnder, openCardsReferencing, processCwdsUnder, realpathOrNull } from './worktreeCloseout';
import { describeChanges, realChanges } from './unityNoise';
import { removeCleanWorktree } from './worktreeRemove';

/** A Unity worktree untouched this long loses its Library/, Temp/ and obj/ (tools rebuild them). */
export const CACHE_IDLE_DAYS = 7;
/** Non-git scratch untouched this long moves to the dated holding folder. */
export const HOLD_IDLE_DAYS = 14;
/** A holding-folder entry is deleted this long after the day it was moved there. */
export const PURGE_HELD_DAYS = 14;
/** Under the scratch root; dot-named so no scan descends into it. */
export const HOLDING_DIR = '.holding';
/** How deep the leftover scan looks for repos under the scratch root. */
export const SCRATCH_SCAN_DEPTH = 5;

const UNITY_CACHE_DIRS = ['Library', 'Temp', 'obj'];
const DAY_MS = 86_400_000;
const FIND_TIMEOUT_MS = 300_000;
/** Lines listed per report section before the rest collapse into one line (kept trees are never capped). */
const REPORT_MAX_LINES = 20;
const SCRATCH_MARK = '.hive-scratch/';
const DAY_NAME = /^\d{4}-\d{2}-\d{2}$/;

export interface ReclaimOptions {
  scratchRoot: string;
  agents: Array<{ id: string; cwd?: string }>;
  tasks: readonly unknown[];
  /** Paths the vault cites (vaultCitedScratchPaths). */
  cited: string[];
  dryRun: boolean;
  nowMs: number;
  log: (event: Record<string, unknown>) => void;
}

export interface ReclaimReport {
  dryRun: boolean;
  removed: Array<{ path: string; of: string; branch?: string; head?: string; sizeBytes: number | null }>;
  caches: Array<{ path: string; owner: string; dirs: string[]; freedBytes: number }>;
  /** Trees with work that is not on the remote: never removed, named to their owner. */
  kept: Array<{ path: string; owner: string; branch?: string; sizeBytes: number | null; why: string[] }>;
  /** Trees whose work is on the remote but that failed the removal audit (in use, an open card, ignored files). */
  skipped: Array<{ path: string; owner: string; why: string[] }>;
  protected: Array<{ path: string; owner: string }>;
  failed: Array<{ path: string; error: string }>;
}

export interface HoldingOptions {
  scratchRoot: string;
  /** Registered agent ids: only `<scratchRoot>/<id>/` is ever held from. */
  agentIds: string[];
  agents: Array<{ id: string; cwd?: string }>;
  /** The ledger: an open card naming an entry keeps it. */
  tasks?: readonly unknown[];
  cited: string[];
  dryRun: boolean;
  nowMs: number;
  log: (event: Record<string, unknown>) => void;
}

export interface HoldingReport {
  dryRun: boolean;
  held: Array<{ from: string; to: string; owner: string; sizeBytes: number | null }>;
  purged: Array<{ path: string; owner: string; sizeBytes: number | null }>;
  protected: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface ReclaimDeps {
  leftover: LeftoverDeps;
  /** 'hit' when `path` holds a `.git` or anything modified after `cutoffMs`, 'none'
   *  when it holds neither, null when it could not be searched. */
  findHit(path: string, cutoffMs: number): Promise<'hit' | 'none' | null>;
  /** Error text, or null once `path` is gone. */
  remove(path: string): Promise<string | null>;
  /** Removes linked worktree `path` of `repo`; error text, or null once it is gone. */
  removeWorktree(repo: string, path: string): string | null;
}

export const realReclaimDeps: ReclaimDeps = {
  leftover: realLeftoverDeps,
  findHit: (path, cutoffMs) => new Promise((res) => {
    const args = [path, '(', '-name', '.git', '-o', '-newermt', `@${Math.floor(cutoffMs / 1000)}`, ')', '-print', '-quit'];
    execFile('nice', ['-n', '19', 'find', ...args], { timeout: FIND_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) =>
      res(err ? null : String(stdout).trim() ? 'hit' : 'none'));
  }),
  remove: async (path) => {
    try { await rm(path, { recursive: true }); return null; } catch (e) { return String((e as Error).message ?? e); }
  },
  removeWorktree: (repo, path) => {
    const r = removeCleanWorktree(repo, path);
    return r.ok ? null : r.error;
  }
};

/** Real path of `p`, or of its nearest existing parent joined with the rest. */
function realish(p: string): string {
  const abs = resolve(p);
  const r = realpathOrNull(abs);
  if (r) return r;
  const parent = dirname(abs);
  return parent === abs ? abs : join(realish(parent), basename(abs));
}

const within = (p: string, root: string): boolean => p === root || p.startsWith(root + sep);

/** True when `p` is a cited path, inside one, or a parent of one. */
export function isProtected(p: string, cited: string[]): boolean {
  const rp = realish(p);
  return cited.some((c) => {
    const rc = realish(c);
    return within(rp, rc) || within(rc, rp);
  });
}

/** The first folder below the scratch root on `p`'s path, or null outside it. */
function ownerOf(p: string, scratchRoot: string): string | null {
  const rel = relative(realish(scratchRoot), realish(p));
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) return null;
  return rel.split(sep)[0] || null;
}

/** Why `dir` is in use: a registered agent's cwd, a process cwd, or a process naming it on its command line. */
function inUse(dir: string, agents: Array<{ id: string; cwd?: string }>): string[] {
  const why: string[] = [];
  const ids = agentsWithCwdUnder(dir, agents);
  if (ids.length) why.push(`agent ${ids.join(', ')} has its cwd in it`);
  const procs = processCwdsUnder(dir);
  if ('error' in procs) why.push(procs.error);
  else if (procs.pids.length) why.push(`process ${procs.pids.slice(0, 5).join(', ')} has its cwd in it`);
  const named = processesNaming(dir);
  if (named.length) why.push(`process ${named.slice(0, 5).join(', ')} names it on its command line`);
  return why;
}

/** Pids whose command line contains `dir` in either spelling (a Unity run's -projectPath). */
function processesNaming(dir: string): number[] {
  const needles = [...new Set([resolve(dir), realpathOrNull(dir) ?? resolve(dir)])];
  let names: string[];
  try { names = readdirSync('/proc'); } catch { return []; }
  const pids: number[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    let cmd: string;
    try { cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').join(' '); } catch { continue; }
    if (needles.some((x) => cmd.includes(x))) pids.push(Number(n));
  }
  return pids;
}

function mtimeOr0(p: string): number {
  try { return statSync(p).mtimeMs; } catch { return 0; }
}

function isUnityProject(p: string): boolean {
  try { return statSync(join(p, 'Assets')).isDirectory() && statSync(join(p, 'ProjectSettings')).isDirectory(); } catch { return false; }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Why a scanned worktree's work would be lost with its folder; empty when it is safe. Commits on a named
 *  branch are safe: removing the folder keeps the branch. A detached HEAD needs its commits on the remote. */
function workNotOnRemote(l: Leftover): string[] {
  const why: string[] = [];
  if (l.pushed !== true && !l.branch) {
    if (!l.remote) why.push('audit needed: no default branch recorded locally (no <remote>/HEAD, no upstream)');
    else if (l.unpushed === null || l.unpushed === undefined) why.push(`audit needed: nothing of ${l.remote} was ever fetched to compare with`);
    else why.push(`${plural(l.unpushed, 'commit')} not on ${l.remote} as last fetched`);
  }
  if (l.dirty !== false) why.push('uncommitted or untracked files');
  return why;
}

/** Checks repeated just before a removal, so nothing changed since the scan. */
async function removalBlockers(l: Leftover, o: ReclaimOptions, d: LeftoverDeps): Promise<string[]> {
  const why: string[] = [];
  const head = (await d.git(l.path, ['rev-parse', 'HEAD']))?.trim();
  if (!head || head !== l.head) why.push('its HEAD moved since the scan');
  const real = await realChanges(l.path, (args) => d.git(l.path, args));
  if (real === null) why.push('git could not read its status');
  else if (real.length) why.push(`it has uncommitted or untracked files: ${describeChanges(real)}`);
  const list = await d.git(l.of, ['worktree', 'list', '--porcelain']);
  const target = realish(l.path);
  const block = (list ?? '').split(/\n\n+/).find((b) => {
    const m = /^worktree (.+)$/m.exec(b);
    return !!m && realish(m[1]) === target;
  });
  if (!block) why.push('git does not list it as a worktree');
  else if (/^locked\b/m.test(block)) why.push('it is locked');
  const audit = await auditWorktree(d, l.path, { agents: o.agents, tasks: o.tasks });
  why.push(...audit.issues);
  why.push(...processesNaming(l.path).slice(0, 1).map(() => 'a process names it on its command line'));
  return why;
}

/** Unity cache folders in `p` that exist and that git does not track. */
async function cacheDirs(p: string, d: LeftoverDeps): Promise<string[]> {
  const dirs: string[] = [];
  for (const name of UNITY_CACHE_DIRS) {
    const dir = join(p, name);
    if (!existsSync(dir)) continue;
    const tracked = await d.git(p, ['ls-files', '--', name]);
    if (tracked === null || tracked.trim()) continue;
    dirs.push(name);
  }
  return dirs;
}

/** Remove finished worktrees under the scratch root and reclaim idle Unity caches.
 *  A worktree is removed only when its commits are on a kept branch or the remote, its tree is clean, it has
 *  been quiet SAFE_QUIET_MS, it is not cited by the vault, and the full closeout audit
 *  passes again right before `git worktree remove` (--force only for a tree holding submodules,
 *  after they are checked; the branch is kept).
 *  A dry run reports the same plan and changes nothing. */
export async function runReclaim(list: Leftover[], o: ReclaimOptions, d: ReclaimDeps = realReclaimDeps): Promise<ReclaimReport> {
  const r: ReclaimReport = { dryRun: o.dryRun, removed: [], caches: [], kept: [], skipped: [], protected: [], failed: [] };
  for (const l of list) {
    if (l.kind !== 'worktree') continue;
    const owner = ownerOf(l.path, o.scratchRoot);
    if (!owner || !existsSync(l.path)) continue;
    if (isProtected(l.path, o.cited)) { r.protected.push({ path: l.path, owner }); continue; }
    const quiet = o.nowMs - l.lastTouchedMs >= SAFE_QUIET_MS;
    const work = workNotOnRemote(l);
    if (work.length) {
      if (quiet) r.kept.push({ path: l.path, owner, ...(l.branch ? { branch: l.branch } : {}), sizeBytes: l.sizeBytes, why: work });
    } else if (quiet) {
      const blockers = await removalBlockers(l, o, d.leftover);
      if (blockers.length) r.skipped.push({ path: l.path, owner, why: blockers });
      else {
        const gone = o.dryRun ? null : d.removeWorktree(l.of, l.path);
        if (gone) r.failed.push({ path: l.path, error: gone });
        else {
          const entry = { path: l.path, of: l.of, ...(l.branch ? { branch: l.branch } : {}), ...(l.head ? { head: l.head } : {}), sizeBytes: l.sizeBytes };
          r.removed.push(entry);
          if (!o.dryRun) o.log({ kind: 'leftover-removed', ...entry });
          continue;
        }
      }
    }
    await reclaimCaches(l, owner, o, d, r);
  }
  return r;
}

async function reclaimCaches(l: Leftover, owner: string, o: ReclaimOptions, d: ReclaimDeps, r: ReclaimReport): Promise<void> {
  if (!isUnityProject(l.path)) return;
  const touched = Math.max(l.lastTouchedMs, ...UNITY_CACHE_DIRS.slice(0, 2).map((n) => mtimeOr0(join(l.path, n))));
  if (o.nowMs - touched < CACHE_IDLE_DAYS * DAY_MS) return;
  if (inUse(l.path, o.agents).length) return;
  const dirs = await cacheDirs(l.path, d.leftover);
  if (!dirs.length) return;
  let freed = 0;
  for (const name of dirs) {
    const dir = join(l.path, name);
    const size = (await d.leftover.sizeOf(dir)) ?? 0;
    const err = o.dryRun ? null : await d.remove(dir);
    if (err) { r.failed.push({ path: dir, error: err }); continue; }
    freed += size;
  }
  r.caches.push({ path: l.path, owner, dirs, freedBytes: freed });
  if (!o.dryRun) o.log({ kind: 'leftover-cache-reclaimed', path: l.path, dirs, freedBytes: freed });
}

/** A path in the holding folder that is not taken yet. */
function freeName(p: string): string {
  if (!existsSync(p)) return p;
  for (let i = 2; ; i++) if (!existsSync(`${p}-${i}`)) return `${p}-${i}`;
}

function listDir(p: string): string[] {
  try { return readdirSync(p).sort(); } catch { return []; }
}

function removeIfEmpty(p: string): void {
  try { if (!readdirSync(p).length) rmdirSync(p); } catch { /* not empty or gone */ }
}

/** Purge holding-folder entries past PURGE_HELD_DAYS, then move idle non-git entries of
 *  each registered agent's scratch folder into `<scratch>/.holding/<UTC day>/<agent>/`.
 *  An entry with a `.git` anywhere inside, anything modified in HOLD_IDLE_DAYS, a live
 *  cwd, an open card or a vault citation stays. A move is a rename on one filesystem, never a copy,
 *  and nothing is held and deleted in the same run. */
export async function runScratchHolding(o: HoldingOptions, d: ReclaimDeps = realReclaimDeps): Promise<HoldingReport> {
  const r: HoldingReport = { dryRun: o.dryRun, held: [], purged: [], protected: [], failed: [] };
  const holding = join(o.scratchRoot, HOLDING_DIR);

  for (const day of listDir(holding)) {
    const dayMs = DAY_NAME.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
    if (!Number.isFinite(dayMs) || o.nowMs - dayMs < PURGE_HELD_DAYS * DAY_MS) continue;
    for (const owner of listDir(join(holding, day))) {
      for (const name of listDir(join(holding, day, owner))) {
        const p = join(holding, day, owner, name);
        const sizeBytes = await d.leftover.sizeOf(p);
        const err = o.dryRun ? null : await d.remove(p);
        if (err) { r.failed.push({ path: p, error: err }); continue; }
        r.purged.push({ path: p, owner, sizeBytes });
        if (!o.dryRun) o.log({ kind: 'scratch-purged', path: p, sizeBytes });
      }
      if (!o.dryRun) removeIfEmpty(join(holding, day, owner));
    }
    if (!o.dryRun) removeIfEmpty(join(holding, day));
  }

  const today = new Date(o.nowMs).toISOString().slice(0, 10);
  const cutoff = o.nowMs - HOLD_IDLE_DAYS * DAY_MS;
  for (const owner of o.agentIds) {
    const own = join(o.scratchRoot, owner);
    for (const name of listDir(own)) {
      if (name.startsWith('.')) continue;
      const p = join(own, name);
      try { if (lstatSync(p).isSymbolicLink()) continue; } catch { continue; }
      if (isProtected(p, o.cited)) { r.protected.push(p); continue; }
      if ((await d.findHit(p, cutoff)) !== 'none') continue;
      if (inUse(p, o.agents).length || openCardsReferencing(o.tasks ?? [], p).length) continue;
      const to = freeName(join(holding, today, owner, name));
      const sizeBytes = await d.leftover.sizeOf(p);
      if (!o.dryRun) {
        try {
          mkdirSync(dirname(to), { recursive: true });
          renameSync(p, to);
        } catch (e) { r.failed.push({ path: p, error: String((e as Error).message ?? e) }); continue; }
        o.log({ kind: 'scratch-held', from: p, to, sizeBytes });
      }
      r.held.push({ from: p, to, owner, sizeBytes });
    }
  }
  return r;
}

/** Split `s` on commas outside braces. */
function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') depth--;
    else if (s[i] === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Shell-style brace expansion; null when the braces do not balance. */
function expandBraces(s: string): string[] | null {
  const open = s.indexOf('{');
  if (open < 0) return s.includes('}') ? null : [s];
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}' && --depth === 0) {
      const out: string[] = [];
      for (const alt of splitTop(s.slice(open + 1, i))) {
        const rest = expandBraces(`${s.slice(0, open)}${alt}${s.slice(i + 1)}`);
        if (!rest) return null;
        out.push(...rest);
      }
      return out;
    }
  }
  return null;
}

const TERMINATORS = new Set(['`', '"', '\'', '(', ')', '[', ']', '<', '>', '|', '*']);

/** The scratch paths a text cites after `.hive-scratch/`, relative to the scratch root. */
function citedIn(text: string): string[] {
  const out: string[] = [];
  for (let i = text.indexOf(SCRATCH_MARK); i >= 0; i = text.indexOf(SCRATCH_MARK, i + 1)) {
    let j = i + SCRATCH_MARK.length;
    let depth = 0;
    for (; j < text.length; j++) {
      const ch = text[j];
      if (/\s/.test(ch) || TERMINATORS.has(ch)) break;
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === ',' && depth === 0) break;
    }
    const raw = text.slice(i + SCRATCH_MARK.length, j);
    // Unbalanced braces: keep the folder before them.
    const paths = expandBraces(raw) ?? [raw.slice(0, raw.lastIndexOf('/', raw.indexOf('{')) + 1)];
    for (const p of paths) out.push(p.replace(/[.,:;/]+$/, ''));
  }
  return out;
}

/** Throws when a folder cannot be listed: a citation it hides would leave its path unprotected. */
function markdownFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const n of readdirSync(dir).sort()) {
      if (n.startsWith('.') || n === 'node_modules') continue;
      const p = join(dir, n);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && n.endsWith('.md')) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Absolute scratch paths the vault's notes cite (in any spelling of the scratch root),
 *  braces expanded. Throws when a note or folder cannot be read. A bare agent folder or the root itself names the convention, not a
 *  thing to keep, and is skipped; so is anything climbing out with `..`. */
export function vaultCitedScratchPaths(vaultRoots: string[], scratchRoot: string, agentIds: string[]): string[] {
  const agents = new Set(agentIds);
  const out = new Set<string>();
  for (const root of vaultRoots) {
    for (const file of markdownFiles(root)) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes(SCRATCH_MARK)) continue;
      for (const rel of citedIn(text)) {
        const parts = rel.split('/').filter(Boolean);
        if (!parts.length || parts.includes('..') || (parts.length === 1 && agents.has(parts[0]))) continue;
        out.add(join(scratchRoot, ...parts));
      }
    }
  }
  return [...out].sort();
}

function gb(bytes: number | null): string {
  return bytes === null ? 'size ?' : `${(bytes / 1e9).toFixed(1)} GB`;
}

const sum = (xs: Array<number | null>): number => xs.reduce<number>((s, x) => s + (x ?? 0), 0);

/** `logged`: each line's action went to log.jsonl, so the collapsed rest can point there. */
function capped(lines: string[], logged = false): string[] {
  if (lines.length <= REPORT_MAX_LINES) return lines;
  return [...lines.slice(0, REPORT_MAX_LINES), `- and ${lines.length - REPORT_MAX_LINES} more${logged ? ' (log.jsonl has each)' : ''}`];
}

/** The standup section: kept trees first, by owner, then what was cited, skipped,
 *  removed, reclaimed, held and purged. Null when there is nothing to say. */
export function formatReclaim(r: ReclaimReport | null, h: HoldingReport | null, home: string): string | null {
  const tilde = (p: string): string => (home && p.startsWith(home + sep) ? `~${p.slice(home.length)}` : p);
  const would = (live: string, dry: string, isDry: boolean): string => (isDry ? dry : live);
  const out: string[] = [];
  if (r?.kept.length) {
    const kept = [...r.kept].sort((a, b) => a.owner.localeCompare(b.owner) || (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    out.push(`Worktrees holding work not on the remote (${kept.length}, ${gb(sum(kept.map((k) => k.sizeBytes)))}; kept, owners must push, merge or delete):`,
      ...kept.map((k) => `- ${k.owner}: \`${tilde(k.path)}\`${k.branch ? ` [${k.branch}]` : ''} ${gb(k.sizeBytes)}: ${k.why.join('; ')}`));
  }
  const cited = [...(r?.protected.map((p) => p.path) ?? []), ...(h?.protected ?? [])];
  if (cited.length) out.push(`Kept because the vault cites them (${cited.length}):`, ...capped(cited.map((p) => `- \`${tilde(p)}\``)));
  if (r?.skipped.length) out.push(`Pushed worktrees not removed (${r.skipped.length}):`, ...capped(r.skipped.map((s) => `- ${s.owner}: \`${tilde(s.path)}\`: ${s.why.join('; ')}`)));
  if (r?.removed.length) {
    out.push(`${would('Removed', 'Would remove', r.dryRun)} ${plural(r.removed.length, 'finished worktree')} (${gb(sum(r.removed.map((x) => x.sizeBytes)))}; branches kept):`,
      ...capped(r.removed.map((x) => `- \`${tilde(x.path)}\`${x.branch ? ` [${x.branch}]` : ''} at ${(x.head ?? '?').slice(0, 12)}, ${gb(x.sizeBytes)}`), !r.dryRun));
  }
  if (r?.caches.length) {
    out.push(`${would('Reclaimed', 'Would reclaim', r.dryRun)} Unity caches in ${plural(r.caches.length, 'idle worktree')}, ${gb(sum(r.caches.map((c) => c.freedBytes)))} freed:`,
      ...capped(r.caches.map((c) => `- ${c.owner}: \`${tilde(c.path)}\` ${c.dirs.join(', ')}: ${gb(c.freedBytes)}`), !r.dryRun));
  }
  if (h?.held.length) {
    out.push(`${would('Moved', 'Would move', h.dryRun)} ${plural(h.held.length, 'idle scratch item')} to holding (${gb(sum(h.held.map((x) => x.sizeBytes)))}; deleted after ${PURGE_HELD_DAYS} days):`,
      ...capped(h.held.map((x) => `- ${x.owner}: \`${tilde(x.from)}\` ${gb(x.sizeBytes)}`), !h.dryRun));
  }
  if (h?.purged.length) {
    out.push(`${would('Deleted', 'Would delete', h.dryRun)} ${plural(h.purged.length, 'held item')} past ${PURGE_HELD_DAYS} days (${gb(sum(h.purged.map((x) => x.sizeBytes)))}):`,
      ...capped(h.purged.map((x) => `- \`${tilde(x.path)}\``), !h.dryRun));
  }
  const failed = [...(r?.failed ?? []), ...(h?.failed ?? [])];
  if (failed.length) out.push(`Scratch clean-up failures (${failed.length}):`, ...capped(failed.map((f) => `- \`${tilde(f.path)}\`: ${f.error}`)));
  return out.length ? out.join('\n') : null;
}
