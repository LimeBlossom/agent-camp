import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { removeTreeSync } from './removeTree';

/** The main checkout a git worktree was added from (parent of the shared .git dir), or null for a plain checkout. */
export function mainCheckoutOf(worktree: string): string | null {
  try {
    const r = spawnSync('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const gitDir = r.stdout.trim();
    if (path.basename(gitDir) !== '.git') return null;
    const main = path.dirname(gitDir);
    return path.resolve(main) === path.resolve(worktree) ? null : main;
  } catch { return null; }
}

/** Package sources Unity must download or clone into Library/PackageCache; builtin, embedded and local need nothing. */
const CACHED_PACKAGE_SOURCES = new Set(['git', 'registry']);

/** Unity in the jail has no network, so a downloaded package (git or registry in Packages/packages-lock.json) cannot
 *  resolve into a throwaway project's empty Library, and a cold resolve eats the compile timeout. Copy the host
 *  repo's already-resolved Library/PackageCache entries for those packages in (reflink where the filesystem allows).
 *  Each entry is copied to a temp name and renamed, so a killed copy never leaves a half package that later runs skip.
 *  Returns the folder names copied; never throws. */
export function seedPackageCache(repo: string, worktree: string): string[] {
  const seeded: string[] = [];
  const plan = planSeed(repo, worktree);
  for (const j of plan) {
    const tmp = tempName(j.dest);
    try {
      const cp = spawnSync('cp', ['-a', '--reflink=auto', j.src, tmp], { encoding: 'utf8' });
      if (cp.status === 0) { fs.renameSync(tmp, j.dest); seeded.push(j.entry); } else removeQuietly(tmp);
    } catch { removeQuietly(tmp); }
  }
  return seeded;
}

/** Copies $1 to the temp name $2, then renames it to $3; a failed copy or rename removes the temp. */
const SEED_ONE = 'cp -a --reflink=auto -- "$1" "$2" && mv -T -- "$2" "$3" || { rm -rf -- "$2"; exit 1; }';

/** Same as seedPackageCache but the copy runs as an async child, so a large or cross-device cache never blocks the event loop.
 *  `confine` wraps each copy's argv (the broker passes a bwrap that binds only the worktree writable): the symlink checks
 *  in planSeed run before the copy, and an agent can swap a link into its worktree while the copy runs. */
export async function seedPackageCacheAsync(repo: string, worktree: string, confine: (argv: string[]) => string[] = (a) => a, shared?: SharedSeed): Promise<string[]> {
  const seeded: string[] = [];
  for (const j of planSeed(repo, worktree, shared)) {
    const [cmd, ...args] = confine(['sh', '-c', SEED_ONE, 'sh', j.src, tempName(j.dest), j.dest]);
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(cmd, args, { stdio: 'ignore' });
      child.on('error', () => resolve(null));
      child.on('close', resolve);
    });
    if (code === 0) seeded.push(j.entry);
  }
  return seeded;
}

/** The bwrap argv that confines a seed copy: the whole filesystem read-only except the worktree, so a link swapped in
 *  mid-copy can only point the write at a read-only path. */
export function seedConfineArgv(bwrap: string, worktree: string): (argv: string[]) => string[] {
  return (argv) => [bwrap, '--ro-bind', '/', '/', '--dev', '/dev', '--bind', worktree, worktree,
    '--unshare-all', '--die-with-parent', '--', ...argv];
}

/** A checkout on a shared Library: seed into its own layer, skipping what the snapshot below already has. */
export interface SharedSeed { library: string; under: string }

interface SeedJob { entry: string; src: string; dest: string }

const TEMP_MARK = '.seeding-';
function tempName(dest: string): string { return path.join(path.dirname(dest), TEMP_MARK + process.pid + '-' + path.basename(dest)); }
function removeQuietly(p: string): void { try { removeTreeSync(p); } catch { /* best effort */ } }
function isSymlink(p: string): boolean { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }

/** The entries still missing from the worktree's cache. Empty when the worktree's Library or PackageCache is a symlink:
 *  the worktree is agent-writable, and a host-side copy through a planted link would write outside it. */
function planSeed(repo: string, worktree: string, shared?: SharedSeed): SeedJob[] {
  const jobs: SeedJob[] = [];
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(worktree, 'Packages', 'packages-lock.json'), 'utf8')) as { dependencies?: Record<string, { source?: string }> };
    const gitNames = Object.entries(lock.dependencies ?? {}).filter(([, v]) => CACHED_PACKAGE_SOURCES.has(String(v?.source))).map(([k]) => k);
    const hostCache = path.join(repo, 'Library', 'PackageCache');
    const wtLibrary = shared?.library ?? path.join(worktree, 'Library');
    const wtCache = path.join(wtLibrary, 'PackageCache');
    if (!gitNames.length || !fs.existsSync(hostCache) || path.resolve(hostCache) === path.resolve(wtCache)) return jobs;
    if (isSymlink(wtLibrary) || isSymlink(wtCache)) return jobs;
    const wanted = fs.readdirSync(hostCache).filter((e) => gitNames.some((n) => e.startsWith(n + '@')) && !fs.existsSync(path.join(wtCache, e))
      && !(shared && fs.existsSync(path.join(shared.under, 'PackageCache', e))));
    if (!wanted.length) return jobs;
    fs.mkdirSync(wtCache, { recursive: true });
    if (isSymlink(wtLibrary) || isSymlink(wtCache)) return jobs;
    for (const entry of wanted) jobs.push({ entry, src: path.join(hostCache, entry), dest: path.join(wtCache, entry) });
  } catch { /* no lock file or unreadable cache: Unity resolves (or fails) as before */ }
  return jobs;
}
