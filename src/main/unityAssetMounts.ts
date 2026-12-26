import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import * as realFs from 'node:fs';
import type { Dirent } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';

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
/** What a run sees at `dst` (a path in its checkout) of `src` (the same path in the main checkout). The run writes to a
 *  layer of its own (unityPrivateAssets), never to either side.
 *  file: a single loose file (Trees.meta); the rest are folders.
 *  over: the checkout has something of its own there, which wins over the main checkout's.
 *  at:   the checkout has a link to the main checkout's art there; the sandbox mounts on the link's real target. */
export interface AssetMount { src: string; dst: string; file?: true; over?: true; at?: string }
/** What a launch copies into the checkout, and the marker of each folder it fills piece by piece. */
export interface AssetCopies { copies: AssetMount[]; filling: string[] }

/** Makes each mount point and returns the folders this call created (the topmost new folder of each),
 *  so cleanup removes only those. A failure partway removes what was already made, then rethrows. */
export function makeMountPoints(mounts: AssetMount[]): string[] {
  const created: string[] = [];
  for (const m of mounts) {
    if (m.at || m.over) continue; // already there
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

/** The mounts that give `project` each listed folder its main checkout has, at most one per folder. A folder the
 *  checkout holds whole is left alone, and a run on the main checkout itself gets none, so it writes its own art. A
 *  listed folder the main checkout lacks refuses the run and names it, as does a folder path that leaves the project. */
export function gitignoredAssetMounts(project: string, assets: GitignoredAssets | null | undefined): Checked<AssetMount[]> {
  if (!assets) return { ok: true, value: [] };
  const out: AssetMount[] = [];
  const onSource = realAssetSource(project) === realAssetSource(assets.source);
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
    const mount = onSource ? null : linkedMount(project, assets.source, rel) ?? missingMount(src, dst);
    if (mount) out.push(mount);
  }
  return { ok: true, value: uncovered(out) };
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

/** A mount that only keeps the run off a link the checkout holds to a loose file of the main checkout. */
const looseLink = (m: AssetMount): boolean => Boolean(m.file && (m.over || m.at));

/** The files under `src` that the checkout lacks at `dst`. A folder mount stands for every one of them. */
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
  const nameSome = (files: string[]): string => files.slice(0, MISSING_FILES_NAMED).map((f) => relative(project, f)).join(', ');
  const stringBytes = (s: string): number => Buffer.byteLength(s) + 1 + POINTER_BYTES;
  let bytes = NON_MOUNT_BYTES;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) bytes += stringBytes(`${k}=${v}`);
  for (const m of mounts) bytes += stringBytes('--bind') + stringBytes(m.src) + stringBytes(m.dst);
  if (NON_MOUNT_ARGS + mounts.length * ARGS_PER_MOUNT <= BWRAP_MAX_ARGS && bytes <= ARG_MAX_BYTES) return null;
  const links = mounts.filter(looseLink).map((m) => m.dst);
  if (links.length > mounts.length / 2) {
    return `${MOUNT_LIMIT_PREFIX}${project} holds ${links.length} links to loose art files of the main checkout ${source} (${nameSome(links)}, ...), too many to mount one by one. Replace each link with a copy of its file, then submit again.`;
  }
  const files = mounts.filter((m) => !looseLink(m)).flatMap(missingFiles);
  const fix = os_.fs.existsSync(join(project, ART_FILL_SCRIPT))
    ? `Run \`bash ${shellQuote(join(project, ART_FILL_SCRIPT))} ${shellQuote(project)}\``
    : `Copy the missing files from the main checkout ${source} into ${project}`;
  return `${MOUNT_LIMIT_PREFIX}${project} lacks ${files.length} gitignored art files (${nameSome(files)}, ...), too many to mount one by one. ${fix}, then submit again.`;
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

/** The folder Unity imports, listed in the main checkout for what git ignores. */
const ASSETS_ROOT = 'Assets';
/** Names Unity never imports: hidden (.idea), backup (Old~), cvs and .tmp. */
const UNITY_SKIPS = /^\.|~$|^cvs$|\.tmp$/i;
const NOT_A_REPO = /not a git repository/i;

/** The paths under Assets/ that git ignores in the main checkout `source`: a wholly ignored folder is one entry. None
 *  when `source` is not a git checkout; any other git failure is a refusal, since the run could be missing a folder
 *  nobody can name. */
function ignoredAssetPaths(source: string): Checked<string[]> {
  if (!os_.fs.existsSync(source)) return { ok: true, value: [] };
  try {
    const listed = os_.git(['-C', source, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', ASSETS_ROOT],
      { encoding: 'utf8', maxBuffer: LS_FILES_MAX_BUFFER, stdio: 'pipe' });
    // git ends a folder with a slash, but not a link to one.
    return { ok: true, value: listed.split('\0').map((entry) => entry.replace(/\/$/, '')).filter(Boolean) };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (NOT_A_REPO.test(why)) return { ok: true, value: [] };
    return { ok: false, reason: `could not list the gitignored asset folders of the main checkout ${source}, so the run could be missing some (${why.trim()})` };
  }
}

/** The main checkout of a git worktree, for a project no config entry names; null for any other project. */
function worktreeSource(project: string): string | null {
  let out: string;
  try {
    out = os_.git(['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix'], { encoding: 'utf8', stdio: 'pipe' });
  } catch { return null; }
  const [commonDir, prefix = ''] = out.split('\n');
  return basename(commonDir) === '.git' ? join(dirname(commonDir), prefix) : null;
}

/** What to copy into `project` so it has each folder git ignores under Assets/ in the main checkout that no mount of
 *  `assets` gives it, with the folder's .meta (without it Unity gives the folder a new GUID). Where the project holds
 *  part of such a folder, its missing subfolders are added and its loose files are left alone, unless a marker says
 *  that part is what an unfinished copy left. */
function ignoredAssetCopies(project: string, source: string, assets: GitignoredAssets | null, ignored: string[]): AssetCopies {
  const filling: string[] = [];
  const mounted = (assets?.folders ?? []).map((f) => f.replace(/\\/g, '/').replace(/\/+$/, ''));
  const nonMeta = new Map<string, boolean>();
  const out: AssetMount[] = [];
  const copyFile = (rel: string): void => {
    const dst = join(project, rel);
    if (!mounted.includes(rel) && os_.fs.existsSync(join(source, rel)) && !os_.fs.existsSync(dst)) out.push({ src: join(source, rel), dst, file: true });
  };
  const visit = (folder: string): void => {
    if (mounted.some((m) => folder.startsWith(m + '/')) || !isNonEmptyDir(join(source, folder))) return;
    copyFile(folder + META_SUFFIX);
    if (mounted.includes(folder)) return;
    const marker = join(project, folder, COPY_UNFINISHED);
    const unfinished = os_.fs.existsSync(marker);
    const own = !unfinished && hasNonMetaFile(join(project, folder), nonMeta);
    // A mount inside the folder keeps its place: the rest is copied around it.
    if (!own && !mounted.some((m) => m.startsWith(folder + '/'))) {
      out.push({ src: join(source, folder), dst: join(project, folder) });
      // The whole copy lays the folder's old marker over itself.
      if (unfinished) filling.push(marker);
      return;
    }
    const before = out.length;
    for (const e of os_.fs.readdirSync(join(source, folder), { withFileTypes: true })) {
      if (UNITY_SKIPS.test(e.name)) continue;
      if (e.isDirectory()) visit(`${folder}/${e.name}`);
      else if (!own && !e.name.endsWith(META_SUFFIX)) { copyFile(`${folder}/${e.name}`); copyFile(`${folder}/${e.name}${META_SUFFIX}`); }
    }
    // This folder is filled one piece at a time, so a failure leaves some of it behind.
    if (unfinished || (!own && out.length > before)) filling.push(marker);
  };
  // Folders Unity would import, and that hold something.
  ignored.filter((rel) => !rel.split('/').some((name) => UNITY_SKIPS.test(name)) && isNonEmptyDir(join(source, rel))).forEach(visit);
  return { copies: out, filling };
}

/** Hidden from Unity, and one fixed name per target so the next run removes what a killed copy left. */
const COPY_TEMP = '.camp-copy-';
/** Characters of a failed copy's stderr the refusal carries. */
const COPY_ERROR_TAIL = 400;
/** Copies $1 to the temp name $2, lays what $3 already holds over it, then moves it to $3; a failure removes the temp. */
const COPY_ONE = 'mkdir -p -- "${3%/*}" && rm -rf -- "$2" && cp -a --reflink=auto -- "$1" "$2"'
  + ' && { [ ! -d "$3" ] || { cp -a -- "$3/." "$2/" && rm -rf -- "$3"; }; } && mv -T -- "$2" "$3" || { rm -rf -- "$2"; exit 1; }';

/** Hidden from Unity. In a folder from before its first piece is copied until the whole plan has landed, so the next
 *  run does not take what a failed or killed copy left for the checkout's own files. */
const COPY_UNFINISHED = '.camp-copy-unfinished';
/** Creates each marker given as an argument. */
const MARK = 'for m; do mkdir -p -- "${m%/*}" && : > "$m" || exit 1; done';
const UNMARK = 'rm -f -- "$@"';

/** Makes the plan's copies, one child process at a time so a large folder never blocks the event loop. Returns why the
 *  run must be refused, or null. `confine` wraps each argv, as for seedPackageCacheAsync. */
export async function copyIgnoredAssets({ copies, filling }: AssetCopies, confine: (argv: string[]) => string[] = (a) => a): Promise<string | null> {
  const sh = (script: string, args: string[]): Promise<string | null> => {
    const [cmd, ...argv] = confine(['sh', '-c', script, 'sh', ...args]);
    return new Promise((done) => {
      let err = '';
      const child = spawn(cmd, argv, { stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr?.on('data', (d) => { err = (err + d).slice(-COPY_ERROR_TAIL); });
      child.on('error', (e) => done(e.message));
      child.on('close', (code) => done(code === 0 ? null : err.trim() || `exit ${code}`));
    });
  };
  if (filling.length) {
    const failed = await sh(MARK, filling);
    if (failed) return `refused: could not start copying the gitignored assets, so the run would be missing them (${failed})`;
  }
  for (const { src, dst, file } of copies) {
    // "/." follows a source that is itself a link to a folder.
    const failed = await sh(COPY_ONE, [file ? src : `${src}/.`, join(dirname(dst), COPY_TEMP + basename(dst)), dst]);
    if (failed) return `refused: could not copy the gitignored asset ${src} to ${dst}, so the run would be missing it (${failed})`;
  }
  if (filling.length) {
    const failed = await sh(UNMARK, filling);
    if (failed) return `refused: could not finish copying the gitignored assets (${failed})`;
  }
  return null;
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

/** The one mount that gives the checkout what it lacks of `src` at `dst`, or null when it holds all of it as its own.
 *  The main checkout's side alone when the checkout has nothing there; both, the checkout's files winning, when it has
 *  part, or has hardlinks to the main checkout's files, which a write in place would change. */
function missingMount(src: string, dst: string): AssetMount | null {
  if (os_.fs.statSync(src).isFile()) return os_.fs.existsSync(dst) ? null : { src, dst, file: true };
  if (!os_.fs.existsSync(dst)) return { src, dst };
  // A tracked file where main has a folder cannot be mounted over or read as a folder: leave it.
  if (!os_.fs.statSync(dst).isDirectory()) return null;
  // A listed pack tracked as .meta only (GT's paid packs) shows main's metas too.
  if (os_.fs.readdirSync(dst).length === 0 || (!hasNonMetaFile(dst) && hasNonMetaFile(src))) return { src, dst };
  return lacksSome(src, dst) || (sameDrive(src, dst) && holdsHardlink(src, dst)) ? { src, dst, over: true } : null;
}

/** True when some file or folder under `src` is missing at the same place under `dst`; stops at the first. */
function lacksSome(src: string, dst: string): boolean {
  let entries: Dirent[];
  try { entries = os_.fs.readdirSync(src, { withFileTypes: true }); } catch { return false; }
  return entries.some((e) => {
    const to = join(dst, e.name);
    if (!os_.fs.existsSync(to)) return e.isFile() || e.isDirectory();
    return e.isDirectory() && os_.fs.statSync(to).isDirectory() && lacksSome(join(src, e.name), to);
  });
}

const realOrNull = (p: string): string | null => { try { return os_.fs.realpathSync(p); } catch { return null; } };

/** The mount for a `rel` that is, or lies in, a symlink from the checkout to the same place in the main checkout: the
 *  highest such path. Null when it is no such link. */
function linkedMount(project: string, source: string, rel: string): AssetMount | null {
  let hit: AssetMount | null = null;
  for (let p = rel.replace(/\/+$/, ''); p !== '.'; p = dirname(p)) {
    const src = join(source, p);
    const dst = join(project, p);
    const at = realOrNull(dst);
    if (at === null || at !== realOrNull(src)) break;
    hit = { src, dst, at, ...(os_.fs.statSync(src).isFile() ? { file: true } : {}) };
  }
  return hit;
}

/** True when some file at `dst` is a hardlink of the main checkout's file at the same place; stops at the first. */
function holdsHardlink(src: string, dst: string): boolean {
  try {
    const to = os_.fs.statSync(dst);
    if (to.isFile()) {
      if (to.nlink < 2) return false; // most files: no look at the main checkout
      const from = os_.fs.statSync(src);
      return to.ino === from.ino && to.dev === from.dev;
    }
    return to.isDirectory() && os_.fs.readdirSync(dst, { withFileTypes: true })
      .some((e) => (e.isFile() || e.isDirectory()) && holdsHardlink(join(src, e.name), join(dst, e.name)));
  } catch { return false; } // not in the main checkout: the checkout's own
}

/** A hardlink never crosses drives, so a checkout on another one needs no walk. */
const sameDrive = (a: string, b: string): boolean => os_.fs.statSync(a).dev === os_.fs.statSync(b).dev;

/** The mounts that keep a run off the main checkout's files where the checkout holds links to them: a write in place
 *  through a hardlink changes both. Covers every ignored path, listed in the asset setting or not. */
function linkedMounts(project: string, source: string, ignored: string[]): AssetMount[] {
  return ignored.flatMap((rel): AssetMount[] => {
    const src = join(source, rel);
    const dst = join(project, rel);
    if (!os_.fs.existsSync(dst) || !os_.fs.existsSync(src)) return [];
    const linked = linkedMount(project, source, rel);
    if (linked) return [linked];
    return sameDrive(src, dst) && holdsHardlink(src, dst) ? [{ src, dst, over: true, ...(os_.fs.statSync(dst).isFile() ? { file: true } : {}) }] : [];
  });
}

/** `mounts` without the ones another folder mount already gives the run. */
function uncovered(mounts: AssetMount[]): AssetMount[] {
  const place = (m: AssetMount): string => m.at ?? m.dst;
  const folders = new Set(mounts.filter((m) => !m.file).map(place));
  const seen = new Set<string>();
  return mounts.filter((m) => {
    if (seen.has(place(m))) return false;
    seen.add(place(m));
    for (let dir = dirname(place(m)); dir !== dirname(dir); dir = dirname(dir)) if (folders.has(dir)) return false;
    return true;
  });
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

/** What a launch takes from the main checkout: paths to mount, paths to copy, and the checkout the mounts read. */
export interface AssetPlan extends AssetCopies { mounts: AssetMount[]; source: string | null }

/** Plans a request's gitignored assets and refuses mounts that would not fit on the bwrap command line. */
export class AssetMountPlanner {
  /** Request file -> the stamp of the content whose mounts were measured, so a queued request is walked once, not every
   *  tick. A request refiled or rewritten under the same name has a new stamp, however the old one ended. */
  private readonly measured = new Map<string, string>();

  constructor(private readonly assetsOf: (project: string) => GitignoredAssets | null) {}

  /** What the launch mounts and copies, or why it is refused. Every broker run goes through here. */
  plan(filePath: string, project: string, env: Record<string, string>): Checked<AssetPlan> {
    const assets = withIgnoredOrphanFolders(project, this.assetsOf(project));
    mirrorEmptyFolders(project, assets);
    const listed = this.fitting(filePath, project, assets, env);
    if (!listed.ok) return listed;
    let mounts = listed.value;
    let copies: AssetCopies = { copies: [], filling: [] };
    const source = assets?.source ?? worktreeSource(project);
    if (source && realAssetSource(project) !== realAssetSource(source)) {
      const ignored = ignoredAssetPaths(source);
      if (!ignored.ok) return ignored;
      mounts = uncovered([...mounts, ...linkedMounts(project, source, ignored.value)]);
      const tooMany = mountLimitReason(project, source, mounts, { ...process.env, ...env });
      if (tooMany) return { ok: false, reason: tooMany };
      copies = ignoredAssetCopies(project, source, assets, ignored.value);
    }
    const orphans = orphanMetaReason(project, [...mounts, ...copies.copies]);
    if (orphans) return { ok: false, reason: orphans };
    return { ok: true, value: { mounts, ...copies, source: mounts.length > 0 && source ? realAssetSource(source) : null } };
  }

  /** The mounts of the listed folders, or why they do not fit. */
  private fitting(filePath: string, project: string, assets: GitignoredAssets | null, env: Record<string, string>): ReturnType<typeof gitignoredAssetMounts> {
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
