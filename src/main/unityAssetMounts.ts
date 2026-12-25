import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as realFs from 'node:fs';
import type { Dirent } from 'node:fs';
import { execFileSync } from 'node:child_process';

/** The fs subset and git runner this module uses; tests swap them with setAssetMountsOs. */
export interface AssetMountsOs {
  fs: Pick<typeof realFs, 'existsSync' | 'mkdirSync' | 'statSync' | 'readdirSync' | 'unlinkSync' | 'rmdirSync' | 'realpathSync' | 'writeFileSync'>;
  git: (args: string[], opts: { encoding?: 'utf8'; maxBuffer?: number; stdio?: 'pipe' }) => string;
}
const realOs: AssetMountsOs = { fs: realFs, git: (args, opts) => execFileSync('git', args, opts) as unknown as string };
let os_: AssetMountsOs = realOs;
/** Swaps the fs and git runner; returns the restore. */
export function setAssetMountsOs(next: AssetMountsOs | null): () => void {
  const prev = os_;
  os_ = next ?? realOs;
  return () => { os_ = prev; };
}

type Checked<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Gitignored folders a project needs that a fresh checkout lacks (Assets/_Derived, paid packs). */
export interface GitignoredAssets { source: string; folders: string[] }
/** `file` marks a single loose file (Trees.meta); the rest are folders. */
export interface AssetMount { src: string; dst: string; file?: true }

/** Makes each mount point and returns the folders this call created (the topmost new folder of each),
 *  so cleanup removes only those. A failure partway removes what was already made, then rethrows. */
export function makeMountPoints(mounts: AssetMount[]): string[] {
  const created: string[] = [];
  for (const m of mounts) {
    // One segment at a time, so a failure partway (ENOSPC, EACCES) knows which parents it made.
    const dirPath = m.file ? dirname(m.dst) : m.dst;
    const missing: string[] = [];
    for (let dir = dirPath; !os_.fs.existsSync(dir) && dirname(dir) !== dir; dir = dirname(dir)) missing.unshift(dir);
    const made: string[] = [];
    try {
      for (const dir of missing) {
        os_.fs.mkdirSync(dir);
        made.push(dir);
      }
      if (m.file) {
        os_.fs.writeFileSync(m.dst, '', { flag: 'wx' });
        made.push(m.dst);
      }
    } catch (e) {
      for (const dir of made.reverse()) {
        try { if (dir === m.dst && m.file) os_.fs.unlinkSync(dir); else os_.fs.rmdirSync(dir); } catch { /* keep going up */ }
      }
      removeMountPoints(created, mounts);
      throw e;
    }
    if (!m.file && missing.length === 0 && !os_.fs.statSync(m.dst).isDirectory()) {
      removeMountPoints(created, mounts);
      throw new Error(`mount point ${m.dst} exists and is not a folder`);
    }
    if (made.length > 0) created.push(made[0]);
    if (m.file && made.length > 1 && made[made.length - 1] === m.dst) created.push(m.dst);
  }
  return created;
}

/** Removes the folders `makeMountPoints` created, deepest first; a non-empty one is left. */
export function removeMountPoints(created: string[], mounts: AssetMount[]): void {
  for (const m of mounts) {
    if (m.file && created.includes(m.dst)) { try { os_.fs.unlinkSync(m.dst); } catch { /* already gone */ } }
  }
  // A file mount's parent folder may have been created for it; walk up from there too.
  const dsts = mounts.map((m) => (m.file ? dirname(m.dst) : m.dst));
  for (const top of [...created].sort((a, b) => b.length - a.length)) {
    for (const dst of dsts.filter((d) => d === top || d.startsWith(top + sep)).sort((a, b) => b.length - a.length)) {
      let dir = dst;
      while (dir === top || dir.startsWith(top + sep)) {
        try { os_.fs.rmdirSync(dir); } catch { break; }
        dir = dirname(dir);
      }
    }
  }
}

/** Real path of a gitignored asset source, for serializing concurrent runs that share it. */
export function realAssetSource(source: string): string {
  try { return os_.fs.realpathSync(source); } catch { return resolve(source); }
}

/** The writable mounts that give `project` each listed folder its main checkout has. A folder the
 *  checkout already has (non-empty) is left alone. A listed folder the main checkout lacks refuses the
 *  run and names it, as does a folder path that leaves the project. */
export function gitignoredAssetMounts(project: string, assets: GitignoredAssets | null | undefined): Checked<AssetMount[]> {
  if (!assets) return { ok: true, value: [] };
  const out: AssetMount[] = [];
  for (const folder of assets.folders) {
    const rel = folder.replace(/\\/g, '/');
    if (!rel || isAbsolute(rel) || rel.split('/').includes('..')) {
      return { ok: false, reason: `gitignored asset folder "${folder}" must be a path inside the project` };
    }
    const dst = join(project, rel);
    const src = join(assets.source, rel);
    if (!os_.fs.existsSync(src)) {
      if (isNonEmptyDir(dst)) continue;
      return { ok: false, reason: `gitignored asset folder "${folder}" is missing from its main checkout (${src}); copy it there, then rerun` };
    }
    out.push(...missingFolderMounts(src, dst));
  }
  return { ok: true, value: out };
}

/** bwrap's own cap on its arguments, measured on 0.9.0: "Exceeded maximum number of arguments 9000". */
const BWRAP_MAX_ARGS = 9000;
/** The kernel's cap on argv plus environment, strings and pointers together (getconf ARG_MAX, 8 MiB stack). */
const ARG_MAX_BYTES = 2 * 1024 * 1024;
/** What the mounts must leave for the rest: bwrap's fixed binds, the overlays, the Unity command and the wrappers. */
const NON_MOUNT_ARGS = 200;
const NON_MOUNT_BYTES = 64 * 1024;
/** execve counts an 8-byte pointer for each argument and environment entry. */
const POINTER_BYTES = 8;
/** bwrap takes a mount as flag, source, destination. */
const ARGS_PER_MOUNT = 3;
/** Missing files a refusal names before it gives the count alone. */
const MISSING_FILES_NAMED = 3;
/** A project's own script that copies the gitignored art it lacks and never overwrites. */
const ART_FILL_SCRIPT = 'scripts/unity-art.sh';
/** Starts every mount-limit reason, so a gate can tell it from a compile failure. */
export const MOUNT_LIMIT_PREFIX = 'half-filled checkout: ';

/** The files under `src` that the checkout lacks at `dst`. A folder bind stands for every one of them. */
function missingFiles({ src, dst, file }: AssetMount): string[] {
  if (file) return [dst];
  let entries: Dirent[];
  try { entries = os_.fs.readdirSync(src, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const to = join(dst, e.name);
    if (e.isDirectory()) return missingFiles({ src: join(src, e.name), dst: to });
    return e.isFile() && !os_.fs.existsSync(to) ? [to] : [];
  });
}

/** One bash word that reads back as `s`, whatever it holds. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Why `mounts` would not fit on the bwrap command line, with the way to fill the checkout, or null. */
export function mountLimitReason(project: string, source: string, mounts: AssetMount[], env: Record<string, string | undefined>): string | null {
  const stringBytes = (s: string): number => Buffer.byteLength(s) + 1 + POINTER_BYTES;
  let bytes = NON_MOUNT_BYTES;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) bytes += stringBytes(`${k}=${v}`);
  for (const m of mounts) bytes += stringBytes('--bind') + stringBytes(m.src) + stringBytes(m.dst);
  if (NON_MOUNT_ARGS + mounts.length * ARGS_PER_MOUNT <= BWRAP_MAX_ARGS && bytes <= ARG_MAX_BYTES) return null;
  const files = mounts.flatMap(missingFiles);
  const named = files.slice(0, MISSING_FILES_NAMED).map((f) => relative(project, f)).join(', ');
  const fix = os_.fs.existsSync(join(project, ART_FILL_SCRIPT))
    ? `Run \`bash ${shellQuote(join(project, ART_FILL_SCRIPT))} ${shellQuote(project)}\``
    : `Copy the missing files from the main checkout ${source} into ${project}`;
  return `${MOUNT_LIMIT_PREFIX}${project} lacks ${files.length} gitignored art files (${named}, ...), too many to mount one by one. ${fix}, then submit again.`;
}

/** Unity owns the .meta files under these roots; a tracked .meta elsewhere (Tools/) is never imported. */
const UNITY_META_ROOTS = /^(Assets|Packages)\//;
const META_SUFFIX = '.meta';
/** Orphan metas a refusal names before it gives the count alone. */
const ORPHAN_METAS_NAMED = 3;
/** git ls-files of a large Unity repo (27k paths) runs to a few MB. */
const LS_FILES_MAX_BUFFER = 256 * 1024 * 1024;

/** True when one of `mounts` gives the run `p`: a loose-file mount of it, or a folder mount whose source has it. */
function mountedFor(p: string, mounts: AssetMount[]): boolean {
  return mounts.some((m) => {
    if (m.file) return m.dst === p;
    const rel = relative(m.dst, p);
    return !rel.startsWith('..') && !isAbsolute(rel) && os_.fs.existsSync(join(m.src, rel));
  });
}

/** Tracked .meta files under Assets/ or Packages/ of `project` whose asset (file or folder) is neither in
 *  the checkout nor given by `mounts`. Unity deletes each one on import ("A meta data file (.meta) exists
 *  but its asset ... can't be found"). Empty when `project` is not a git checkout. */
export function orphanMetas(project: string, mounts: AssetMount[]): string[] {
  let listed: string;
  try {
    listed = os_.git(['-C', project, 'ls-files', '-z', '--', `*${META_SUFFIX}`], { encoding: 'utf8', maxBuffer: LS_FILES_MAX_BUFFER });
  } catch { return []; }
  const out: string[] = [];
  for (const rel of listed.split('\0')) {
    if (!rel.endsWith(META_SUFFIX) || !UNITY_META_ROOTS.test(rel)) continue;
    const asset = join(project, rel.slice(0, -META_SUFFIX.length));
    if (os_.fs.existsSync(asset) || mountedFor(asset, mounts)) continue;
    out.push(rel);
  }
  return out;
}

/** Why a run on `project` would cost it tracked files, or null: its orphan metas, counted and the first named. */
export function orphanMetaReason(project: string, mounts: AssetMount[]): string | null {
  const orphans = orphanMetas(project, mounts);
  if (orphans.length === 0) return null;
  const named = orphans.slice(0, ORPHAN_METAS_NAMED).join(', ');
  return `${orphans.length} tracked .meta files in ${project} have no asset (${named}${orphans.length > ORPHAN_METAS_NAMED ? ', ...' : ''}); Unity deletes a .meta whose asset is missing, so the run was refused. Give the checkout the gitignored folders holding those assets (unityGitignoredAssets for this repo's origin, or copy them in), then rerun`;
}

/** `assets` plus, for each orphan meta whose asset the main checkout has and git ignores, the highest folder under
 *  Assets/ or Packages/ that the tree holds as metas only, else the asset file alone. A partly tracked folder is
 *  never bound whole, so main's uncommitted files stay out. A hand-kept folder list that misses one pack otherwise refuses every run. */
export function withIgnoredOrphanFolders(project: string, assets: GitignoredAssets | null): GitignoredAssets | null {
  if (!assets) return assets;
  const covered = (p: string): boolean => assets.folders.some((f) => p === f || p.startsWith(f + '/'));
  const firstOrphan = new Map<string, string>();
  const nonMeta = new Map<string, boolean>();
  for (const rel of orphanMetas(project, [])) {
    const asset = rel.slice(0, -META_SUFFIX.length);
    const parts = asset.split('/');
    let folder = '';
    for (let n = 2; n <= parts.length && !folder; n++) {
      const candidate = parts.slice(0, n).join('/');
      if (!hasNonMetaFile(join(project, candidate), nonMeta)) folder = candidate;
    }
    if (folder && !covered(folder) && !firstOrphan.has(folder)) firstOrphan.set(folder, asset);
  }
  const extra: string[] = [];
  for (const [folder, asset] of firstOrphan) {
    if (!os_.fs.existsSync(join(assets.source, asset))) continue;
    if (folder !== asset && !isNonEmptyDir(join(assets.source, folder))) continue;
    try {
      os_.git(['-C', assets.source, 'check-ignore', '-q', '--', asset], { stdio: 'pipe' });
      extra.push(folder);
    } catch { /* not ignored, or not a checkout: leave it for the refusal to name */ }
  }
  return extra.length ? { ...assets, folders: [...assets.folders, ...extra] } : assets;
}

/** Creates in `project` each folder an orphan .meta names that the main checkout has empty: git cannot carry an
 *  empty folder, so a fresh tree lacks it and Unity would delete its tracked meta. Returns the folders made. */
export function mirrorEmptyFolders(project: string, assets: GitignoredAssets | null): string[] {
  if (!assets) return [];
  const made: string[] = [];
  for (const rel of orphanMetas(project, [])) {
    const folder = rel.slice(0, -META_SUFFIX.length);
    const src = join(assets.source, folder);
    try {
      if (!os_.fs.statSync(src).isDirectory() || os_.fs.readdirSync(src).length > 0) continue;
      os_.fs.mkdirSync(join(project, folder), { recursive: true });
      made.push(folder);
    } catch { /* absent from main too: leave it for the refusal to name */ }
  }
  return made;
}

/** True when `p` is a directory with at least one entry; a file or a missing path is false. */
function isNonEmptyDir(p: string): boolean {
  try { return os_.fs.statSync(p).isDirectory() && os_.fs.readdirSync(p).length > 0; } catch { return false; }
}

/** True when some file under `dir` is not a .meta; stops at the first one. `memo` holds each folder's answer for one caller's pass. */
function hasNonMetaFile(dir: string, memo = new Map<string, boolean>()): boolean {
  const known = memo.get(dir);
  if (known !== undefined) return known;
  let found = false;
  let entries: Dirent[] = [];
  try { entries = os_.fs.readdirSync(dir, { withFileTypes: true }); } catch { /* missing: no files */ }
  for (const e of entries) {
    if ((e.isFile() && !e.name.endsWith('.meta')) || (e.isDirectory() && hasNonMetaFile(join(dir, e.name), memo))) { found = true; break; }
  }
  memo.set(dir, found);
  return found;
}

/** Mounts for `src` into `dst`: the whole folder when the checkout has none (or an empty one), else only the
 *  subfolders and loose files the checkout lacks, descending into those both have. A partly tracked folder keeps its tracked
 *  files and gains the gitignored subfolders (Assets/_Derived/Trees). */
function missingFolderMounts(src: string, dst: string, top = true): AssetMount[] {
  if (os_.fs.statSync(src).isFile()) return os_.fs.existsSync(dst) ? [] : [{ src, dst, file: true }];
  if (!os_.fs.existsSync(dst)) return [{ src, dst }];
  // A tracked file where main has a folder cannot be mounted over or read as a folder: leave it.
  if (!os_.fs.statSync(dst).isDirectory()) return [];
  if (os_.fs.readdirSync(dst).length === 0) return [{ src, dst }];
  // A listed pack tracked as .meta only (GT's paid packs): one bind of main's whole folder, since one bind per
  // asset runs to ~13k and overflows the bwrap argument list. Main's metas then show for that pack.
  if (top && !hasNonMetaFile(dst) && hasNonMetaFile(src)) return [{ src, dst }];
  const out: AssetMount[] = [];
  let entries: Dirent[];
  try { entries = os_.fs.readdirSync(src, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) {
      if (e.isFile() && !os_.fs.existsSync(join(dst, e.name))) out.push({ src: join(src, e.name), dst: join(dst, e.name), file: true });
      continue;
    }
    out.push(...missingFolderMounts(join(src, e.name), join(dst, e.name), false));
  }
  return out;
}

/** The folders this checkout gets from its main checkout: the config entry whose origin is the checkout's
 *  remote.origin.url. Null with no entries, no matching entry, or a malformed entry. */
export function assetsForProject(entries: unknown, project: string): GitignoredAssets | null {
  if (!Array.isArray(entries)) return null;
  let origin: string;
  try { origin = os_.git(['-C', project, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8' }).trim(); } catch { return null; }
  const hit = entries.find((e: { origin?: unknown }) => e && typeof e === 'object' && e.origin === origin) as
    { source?: unknown; folders?: unknown } | undefined;
  if (!hit || typeof hit.source !== 'string' || !Array.isArray(hit.folders)) return null;
  if (!hit.folders.every((f) => typeof f === 'string')) return null;
  return { source: hit.source, folders: hit.folders as string[] };
}

/** Tells one filing of a request from the next under the same name; null once the file is gone. */
function requestStamp(filePath: string): string | null {
  try {
    const s = os_.fs.statSync(filePath);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch { return null; }
}

/** Plans a request's asset mounts and refuses those that would not fit on the bwrap command line. */
export class AssetMountPlanner {
  /** Request file -> the stamp of the content whose mounts were measured, so a queued request is walked once, not every
   *  tick. A request refiled or rewritten under the same name has a new stamp, however the old one ended. */
  private readonly measured = new Map<string, string>();

  constructor(private readonly assetsOf: (project: string) => GitignoredAssets | null) {}

  /** The run's asset mounts, or why they do not fit. */
  fitting(filePath: string, project: string, assets: GitignoredAssets | null, env: Record<string, string>): ReturnType<typeof gitignoredAssetMounts> {
    const planned = gitignoredAssetMounts(project, assets);
    if (!planned.ok || !assets) return planned;
    this.remember(filePath);
    const tooMany = mountLimitReason(project, assets.source, planned.value, { ...process.env, ...env });
    return tooMany ? { ok: false, reason: tooMany } : planned;
  }

  private remember(filePath: string): void {
    const stamp = requestStamp(filePath);
    if (stamp !== null) this.measured.set(filePath, stamp);
  }

  /** Why a waiting request could never launch, so it is refused now rather than after hours in the queue. One walk of
   *  the listed folders per request and no .meta listing, since this blocks the process. Launch plans again, so a
   *  checkout that changes meanwhile is still caught; other planning refusals wait for launch. */
  queuedRefusal(filePath: string, project: string, env: Record<string, string>): string | null {
    const stamp = requestStamp(filePath);
    if (stamp === null || this.measured.get(filePath) === stamp) return null;
    this.measured.set(filePath, stamp);
    const planned = this.fitting(filePath, project, this.assetsOf(project), env);
    return !planned.ok && planned.reason.startsWith(MOUNT_LIMIT_PREFIX) ? planned.reason : null;
  }
}
