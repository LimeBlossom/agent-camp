/**
 * One warm Unity Library per repo, shared read-only by every checkout of it.
 *
 * A WWR Library is about 16 GB. A checkout with no Library of its own gets an overlay mount instead of a copy: the
 * repo's frozen snapshot below, and a folder holding only what this checkout changed (about 1 GB) on top. The mount
 * lives in the Unity run's own mount namespace, so it needs no root and ends with the run.
 *
 *   <root>/bases/<repo>/<id>/Library   a snapshot. Never written after its rename out of .building-*.
 *   <root>/layers/<project>/           project.json {project, repo, base}, upper/, work/, mnt/ (one checkout's changes)
 *
 * Both sit outside every agent-writable folder: an agent that could plant a link in upper/ would steer a host-side
 * mount. A layer is only valid over the snapshot it was made on, so project.json names it.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { removeTree } from './removeTree';

/** Days before a snapshot is replaced by a newer one, if the repo's Library has changed since. */
export const SHARED_LIBRARY_REFRESH_DAYS_DEFAULT = 7;
const SWEEP_EVERY_MS = 60 * 60_000;
/** A snapshot is not taken with less than this free on its drive. */
const MIN_FREE_BYTES = 60 * 1024 ** 3;
const DAY_MS = 86_400_000;
/** Player-build data, and pid files that name processes of another run. */
const NOT_SHARED = new Set(['PlayerDataCache', 'burst.pid', 'ilpp.pid']);
const PID_FILES = ['burst.pid', 'ilpp.pid'];
const BUILDING = '.building-';
const TRASH = '.trash-';

export interface SharedLayer { base: string; upper: string; work: string; mnt: string }

/** A snapshot kept from the sweep until release(). */
export interface HeldLibrary { library: string; release(): void }

export interface SharedLibraryDeps {
  /** Where snapshots and layers live; null turns sharing off. */
  root(): string | null;
  /** 0 turns sharing off; unset or a bad value means the default. */
  refreshDays(): number | undefined;
  /** The main checkout of a worktree, or null when the project is not one. */
  mainCheckout(project: string): string | null;
  /** Checkouts of a repo whose Library may be snapshotted, best first. */
  sources(repo: string): string[];
  /** True when a live Unity has, or may have, this project open. */
  unityOpen(project: string): boolean;
  log(event: Record<string, unknown>): void;
  now(): number;
  /** Runs a command to its exit code; null when it could not start. */
  exec?(file: string, args: string[]): Promise<number | null>;
  freeBytes?(dir: string): number;
}

interface LayerRecord { project: string; repo: string; base: string }

const key = (path: string): string => createHash('sha1').update(path).digest('hex').slice(0, 12);

/** One overlay to mount: `options` and `mnt` may be relative to `dir`. */
export interface Overlay { dir: string; options: string; mnt: string }

/** The exit code of mount(8) for a failed mount. */
const MOUNT_FAILED = 32;
const MOUNT_THEN_RUN = 'while [ "$1" != -- ]; do (cd "$1" && exec mount -t overlay overlay -o "$2" "$3") || exit ' + MOUNT_FAILED + '; shift 3; done; shift; ' +
  // bwrap refuses to start holding capabilities it was not given by setuid.
  'exec setpriv --ambient-caps=-all --inh-caps=-all "$@"';

/** The command that mounts each overlay in a namespace of its own, then becomes `file args`. It exits without running
 *  `file` when a mount fails. */
export function withOverlays(overlays: Overlay[], file: string, args: string[]): { file: string; args: string[] } {
  if (overlays.length === 0) return { file, args };
  return {
    file: 'unshare',
    args: ['--user', '--map-current-user', '--keep-caps', '--mount', 'sh', '-c', MOUNT_THEN_RUN, 'sh',
      ...overlays.flatMap((o) => [o.dir, o.options, o.mnt]), '--', file, ...args]
  };
}

/** The overlay of a shared Library layer. */
export const layerOverlay = (l: SharedLayer): Overlay =>
  ({ dir: '/', options: `lowerdir=${l.base},upperdir=${l.upper},workdir=${l.work},userxattr`, mnt: l.mnt });

/** The command that mounts the layer at its mnt/ in a namespace of its own, then becomes `file args`. */
export const withSharedLayer = (layer: SharedLayer, file: string, args: string[]): { file: string; args: string[] } =>
  withOverlays([layerOverlay(layer)], file, args);

function execToCode(file: string, args: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: 'ignore' });
    child.on('error', () => resolve(null));
    child.on('close', resolve);
  });
}

const names = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };
const isDir = (p: string): boolean => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };

/** Size and mtime of the two databases a Unity session writes: equal before and after a copy means none wrote during it. */
function databaseStamp(library: string): string | null {
  try {
    return ['ArtifactDB', 'SourceAssetDB'].map((n) => { const s = fs.statSync(join(library, n)); return `${s.size}:${s.mtimeMs}`; }).join(' ');
  } catch { return null; }
}

export class SharedLibraries {
  private readonly inUse = new Set<string>();
  /** Snapshots being copied from, one entry per hold: <repo>/<id>. */
  private readonly holds = new Set<{ base: string }>();
  private readonly snapshots = new Map<string, Promise<string | null>>();
  private seq = 0;
  private sweptMs = 0;
  constructor(private readonly deps: SharedLibraryDeps) {}

  private exec(file: string, args: string[]): Promise<number | null> { return (this.deps.exec ?? execToCode)(file, args); }

  private refreshDays(): number {
    const d = this.deps.refreshDays();
    return typeof d === 'number' && Number.isFinite(d) && d >= 0 ? d : SHARED_LIBRARY_REFRESH_DAYS_DEFAULT;
  }

  private root(): string | null {
    const root = this.deps.root();
    // Overlay options are split on these characters.
    return root && this.refreshDays() > 0 && !/[:,\\]/.test(root) ? root : null;
  }

  private layerDir(root: string, project: string): string { return join(root, 'layers', key(project)); }

  private record(dir: string): LayerRecord | null {
    try {
      const r = JSON.parse(fs.readFileSync(join(dir, 'project.json'), 'utf8')) as LayerRecord;
      return typeof r.project === 'string' && typeof r.repo === 'string' && typeof r.base === 'string' ? r : null;
    } catch { return null; }
  }

  /** Finished snapshots of a repo, oldest first: ids start with a fixed-width timestamp. */
  private bases(root: string, repo: string): string[] {
    return names(join(root, 'bases', repo)).filter((n) => !n.startsWith('.')).sort();
  }

  private baseLibrary(root: string, repo: string, id: string): string { return join(root, 'bases', repo, id, 'Library'); }

  /** True when the project's next run starts from a layer an earlier run imported into. */
  warm(project: string): boolean {
    const root = this.root();
    return !!root && !fs.existsSync(join(project, 'Library', 'ArtifactDB')) && fs.existsSync(join(this.layerDir(root, project), 'upper', 'ArtifactDB'));
  }

  /** The layer this project's run mounts as its Library, or null to run on the project's own. Never throws.
   *  The caller holds the project (one run at a time) and calls release() when the run is over. */
  async acquire(project: string): Promise<SharedLayer | null> {
    this.inUse.add(project);
    try {
      const layer = await this.prepare(project);
      if (!layer) this.release(project);
      return layer;
    } catch (e) {
      this.release(project);
      this.skipped(project, e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  release(project: string): void { this.inUse.delete(project); }

  /** The repo's newest snapshot, kept from the sweep until release(); null when there is none. */
  holdNewest(main: string): HeldLibrary | null {
    const root = this.root();
    const repo = key(main);
    const id = root && this.bases(root, repo).at(-1);
    if (!root || !id) return null;
    const hold = { base: `${repo}/${id}` };
    this.holds.add(hold);
    return { library: this.baseLibrary(root, repo, id), release: () => { this.holds.delete(hold); } };
  }

  private skipped(project: string, reason: string): void { this.deps.log({ kind: 'unity-shared-library-skipped', project, reason }); }

  private async prepare(project: string): Promise<SharedLayer | null> {
    const root = this.root();
    const own = join(project, 'Library');
    if (!root || fs.existsSync(join(own, 'ArtifactDB'))) return null;
    if (fs.lstatSync(own, { throwIfNoEntry: false }) && !isDir(own)) return null;
    const main = this.deps.mainCheckout(project);
    if (!main) return null;
    const repo = key(main);
    const dir = this.layerDir(root, project);
    let id = this.record(dir)?.base ?? null;
    if (!id || this.record(dir)?.repo !== repo || !isDir(this.baseLibrary(root, repo, id))) {
      await this.discard(dir);
      id = this.bases(root, repo).at(-1) ?? await this.snapshot(root, main);
      if (!id) { this.skipped(project, `no snapshot of ${main}'s Library could be taken`); return null; }
      for (const n of ['upper', 'work', 'mnt']) fs.mkdirSync(join(dir, n), { recursive: true });
      fs.writeFileSync(join(dir, 'project.json'), JSON.stringify({ project, repo, base: id } satisfies LayerRecord) + '\n');
    }
    if (this.stale(root, main)) void this.snapshot(root, main);
    const layer = { base: this.baseLibrary(root, repo, id), upper: join(dir, 'upper'), work: join(dir, 'work'), mnt: join(dir, 'mnt') };
    for (const n of PID_FILES) fs.rmSync(join(layer.upper, n), { force: true });
    const probe = withSharedLayer(layer, 'true', []);
    const code = await this.exec(probe.file, probe.args);
    if (code !== 0) { this.skipped(project, `the overlay mount failed (exit ${code})`); return null; }
    fs.mkdirSync(own, { recursive: true });
    this.deps.log({ kind: 'unity-shared-library-in', project, base: layer.base });
    return layer;
  }

  private stale(root: string, main: string): boolean {
    const id = this.bases(root, key(main)).at(-1);
    return !!id && this.deps.now() - Number(id.split('-')[0]) > this.refreshDays() * DAY_MS;
  }

  /** Copies the repo's Library into a new snapshot and returns its id; null when no source can be copied safely now. */
  private snapshot(root: string, main: string): Promise<string | null> {
    const running = this.snapshots.get(main);
    if (running) return running;
    const job = this.takeSnapshot(root, main)
      .catch((e: unknown) => { this.deps.log({ kind: 'unity-shared-library-snapshot-failed', repo: main, reason: e instanceof Error ? e.message : String(e) }); return null; })
      .finally(() => this.snapshots.delete(main));
    this.snapshots.set(main, job);
    return job;
  }

  private async takeSnapshot(root: string, main: string): Promise<string | null> {
    const home = join(root, 'bases', key(main));
    fs.mkdirSync(home, { recursive: true });
    const free = (this.deps.freeBytes ?? ((d) => { const s = fs.statfsSync(d); return s.bavail * s.bsize; }))(home);
    if (free < MIN_FREE_BYTES) throw new Error(`${home} has ${Math.round(free / 1024 ** 3)} GB free`);
    const id = `${String(this.deps.now()).padStart(15, '0')}-${process.pid}-${++this.seq}`;
    const why: string[] = [];
    for (const source of this.deps.sources(main)) {
      const library = join(source, 'Library');
      const before = databaseStamp(library);
      if (!before) { why.push(`${source} has no imported Library`); continue; }
      if (this.deps.unityOpen(source)) { why.push(`Unity has ${source} open`); continue; }
      const building = join(home, BUILDING + id);
      const startedMs = this.deps.now();
      fs.mkdirSync(join(building, 'Library'), { recursive: true });
      const entries = names(library).filter((n) => !NOT_SHARED.has(n)).map((n) => join(library, n));
      const code = await this.exec('nice', ['-n', '19', 'cp', '-a', '--reflink=auto', '-t', join(building, 'Library'), '--', ...entries]);
      if (code === 0 && !this.deps.unityOpen(source) && databaseStamp(library) === before) {
        fs.renameSync(building, join(home, id));
        this.deps.log({ kind: 'unity-shared-library-snapshot', repo: main, source, id, durationMs: this.deps.now() - startedMs });
        return id;
      }
      why.push(code === 0 ? `Unity opened ${source} during the copy` : `copying ${library} failed (exit ${code})`);
      await this.discard(building);
    }
    throw new Error(why.join('; ') || 'no checkout to copy from');
  }

  /** Renames a folder out of use at once, then deletes it. */
  private async discard(dir: string): Promise<void> {
    if (!isDir(dir)) return;
    const trash = join(dir, '..', `${TRASH}${process.pid}-${++this.seq}`);
    fs.renameSync(dir, trash);
    await this.erase(trash);
  }

  private async erase(dir: string): Promise<void> {
    // The kernel leaves work/work with no permissions, and a recursive delete has to list it.
    try { fs.chmodSync(join(dir, 'work', 'work'), 0o700); } catch { /* not a layer, or never mounted */ }
    await removeTree(dir);
  }

  /** The hourly clean-up, called on every broker tick. */
  sweepIfDue(): void {
    if (this.deps.now() - this.sweptMs < SWEEP_EVERY_MS) return;
    this.sweptMs = this.deps.now();
    void this.sweep().catch((e: unknown) => this.deps.log({ kind: 'unity-shared-library-sweep-failed', reason: String(e) }));
  }

  /** Deletes layers whose checkout is gone or whose snapshot was replaced, then snapshots nothing uses. */
  async sweep(): Promise<void> {
    const root = this.root();
    if (!root) return;
    const layers = join(root, 'layers');
    const used = new Set<string>();
    for (const n of names(layers)) {
      const dir = join(layers, n);
      if (n.startsWith(TRASH)) { if (!n.startsWith(`${TRASH}${process.pid}-`)) await this.erase(dir); continue; }
      const r = this.record(dir);
      // No record yet: acquire() is making it, or a Camp died doing so and the next acquire() starts it over.
      if (!r) continue;
      const busy = this.inUse.has(r.project) || this.deps.unityOpen(r.project);
      if (busy || (isDir(r.project) && this.bases(root, r.repo).at(-1) === r.base)) { used.add(`${r.repo}/${r.base}`); continue; }
      await this.discard(dir);
    }
    for (const repo of names(join(root, 'bases'))) {
      const home = join(root, 'bases', repo);
      const newest = this.bases(root, repo).at(-1);
      for (const n of names(home)) {
        const dir = join(home, n);
        if (n.startsWith('.')) {
          const live = n.startsWith(`${TRASH}${process.pid}-`) || (n.startsWith(BUILDING) && n.split('-')[2] === String(process.pid));
          if (!live) await this.erase(dir);
        } else if (n !== newest && !used.has(`${repo}/${n}`) && !this.referenced(root, repo, n)) await this.discard(dir);
      }
    }
  }

  /** Asked again right before a snapshot goes: a run may have started on it, or the gate begun copying it, during the sweep. */
  private referenced(root: string, repo: string, base: string): boolean {
    if ([...this.holds].some((h) => h.base === `${repo}/${base}`)) return true;
    return names(join(root, 'layers')).some((n) => { const r = this.record(join(root, 'layers', n)); return r?.repo === repo && r.base === base; });
  }
}

/** The part of the Unity broker's deps that sharing reads, at each use. */
export interface SharedLibraryBrokerDeps {
  /** Where snapshots live; unset or missing on disk = md-shared-library under resultsRoot. */
  sharedLibraryRoot?(): string | undefined;
  /** Days before the snapshot is retaken; 0 turns sharing off. */
  sharedLibraryRefreshDays?(): number | undefined;
  /** Checkouts of a repo whose Library may be snapshotted, best first. Unset = the main checkout only. */
  sharedLibrarySources?(repo: string): string[];
}

export function brokerSharedLibraries(
  deps: () => SharedLibraryBrokerDeps & { resultsRoot?(): string | null; log(event: Record<string, unknown>): void },
  mainCheckout: (project: string) => string | null, now: () => number, unityOpen: (project: string) => boolean
): SharedLibraries {
  return new SharedLibraries({
    root: () => {
      const set = deps().sharedLibraryRoot?.();
      if (set && fs.existsSync(set)) return set;
      const scratch = deps().resultsRoot?.();
      return scratch ? join(scratch, 'md-shared-library') : null;
    },
    refreshDays: () => deps().sharedLibraryRefreshDays?.(),
    mainCheckout,
    sources: (repo) => deps().sharedLibrarySources?.(repo) ?? [repo],
    unityOpen,
    log: (row) => deps().log(row),
    now
  });
}
