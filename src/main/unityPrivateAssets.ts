/**
 * Private art for a broker run (card 719). A run on an agent's checkout reads the main checkout's gitignored art and can
 * never change it: each mounted folder is an overlay whose lower side is the main checkout, each loose file a copy.
 *
 * One layer per run, <root>/<key>/, outside every folder an agent can write:
 *   run.json   what the next Camp needs to finish it; written first, removed last
 *   <n>/       one per mount: low and top (links to the lower sides, so no path reaches the mount options),
 *              upper, work, mnt; or file, a copy
 *   out/       what the run changed, while it is gathered for the handover
 *
 * When the run ends, an agent's changed files move to <results>/private-assets and the layer goes. A gate run's layer
 * just goes. The handover ends in one rename whose target is recorded before it, so a Camp that dies anywhere in it
 * leaves enough for the next one to finish it once.
 */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join, relative } from 'node:path';
import { removeTree } from './removeTree';
import { withOverlays, type Overlay } from './sharedLibrary';
import type { AssetMount } from './unityAssetMounts';

/** Starts every refusal of a run whose art could not be mounted, so a gate can tell it from a compile failure. */
export const ASSET_OVERLAY_PREFIX = 'refused: art overlay: ';
const LAYERS = 'md-private-assets';
/** In the hive root, for a hive with no results root. */
const HIVE_LAYERS = 'unity-private-assets';
const HANDOVER = 'private-assets';
const DELETED_LIST = 'deleted-files.txt';
/** Days the files of a failed handover stay before the sweep removes them. */
export const KEPT_LAYER_DAYS = 7;
const DAY_MS = 86_400_000;
const SWEEP_EVERY_MS = 60 * 60_000;
/** Characters of a failed command's stderr a refusal carries. */
const ERROR_TAIL = 400;
/** Loose files one shell copies, well under the argument limit. */
const COPY_BATCH = 200;
const OWNER_RWX = 0o700;

/** One mount of a run: its path in the project, the drive and file number of each lower side when it was mounted, and
 *  for a loose file the hash of its copy. */
interface LayerEntry { rel: string; lowers: string[]; sha?: string }
interface RunRecord {
  hive: string; id: string; resultsDir: string; resultsReal: string;
  /** False for a gate run: nobody wants its changes. */
  keep: boolean;
  entries: LayerEntry[];
  /** The folder name the handover's rename goes to, once chosen. */
  handover?: string;
  deletionsUnknown?: true;
  keptAt?: number;
}

/** What the launch mounts for its art. */
export interface ArtLayer { overlays: Overlay[]; binds: Array<{ src: string; dst: string }> }

/** What a run's end says about the art it changed; empty when it changed none. */
export interface ArtHandover {
  /** The folder in the run's results holding the gitignored files it changed. */
  privateAssets?: string;
  /** The run may have deleted gitignored files that could not be listed. */
  deletionsUnknown?: true;
  /** The handover failed: the changed files are still in this folder. */
  privateAssetsKept?: string;
}

/** What a run's mail and card say about the art it changed. */
export function artHandoverLine(r: ArtHandover): string {
  return [
    r.privateAssetsKept ? `The art files this run changed could not be moved to its results; they stay in ${r.privateAssetsKept} for ${KEPT_LAYER_DAYS} days.` : '',
    r.privateAssets ? `Art files this run changed are in ${r.privateAssets}, not in the checkout; copy back the ones you want.` : '',
    r.privateAssets && fs.existsSync(join(r.privateAssets, DELETED_LIST)) ? `The ones it deleted are listed there in ${DELETED_LIST}.` : '',
    r.deletionsUnknown ? 'Which art files it deleted could not be listed.' : ''
  ].filter(Boolean).join(' ');
}

export interface PrivateAssetsDeps {
  /** The hive's real path, or null with no hive. */
  hive(): string | null;
  /** The scratch root run results live under; layers go beside them, so a handover is a rename. */
  resultsRoot(): string | null | undefined;
  now(): number;
  log(event: Record<string, unknown>): void;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const names = (dir: string): string[] => { try { return fs.readdirSync(dir); } catch { return []; } };
const present = (p: string): boolean => { try { fs.lstatSync(p); return true; } catch { return false; } };
/** The drive and file number behind `p`, or null when it is gone. */
const identity = (p: string): string | null => { try { const s = fs.statSync(p); return `${s.dev}:${s.ino}`; } catch { return null; } };

/** Opens the folder the kernel leaves without permissions in an overlay's work folder. */
function unlockWork(mount: string): void {
  try { fs.chmodSync(join(mount, 'work', 'work'), OWNER_RWX); } catch { /* never mounted */ }
}

function exec(file: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const out: Buffer[] = [];
    let err = '';
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d: Buffer) => { out.push(d); });
    child.stderr.on('data', (d: Buffer) => { err = (err + d).slice(-ERROR_TAIL); });
    child.on('error', (e) => done({ code: null, out: '', err: e.message }));
    child.on('close', (code) => done({ code, out: Buffer.concat(out).toString('utf8'), err: err.trim() }));
  });
}

async function fileHash(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

const overlayOf = (dir: string, i: number, lowers: number): Overlay =>
  ({ dir: join(dir, String(i)), options: `lowerdir=${lowers > 1 ? 'top:low' : 'low'},upperdir=upper,workdir=work,userxattr`, mnt: 'mnt' });
const overlaysOf = (dir: string, entries: LayerEntry[]): Overlay[] =>
  entries.flatMap((e, i) => (e.sha === undefined ? [overlayOf(dir, i, e.lowers.length)] : []));

/** Copies $1 to $2, $3 to $4, ... with their exact times, which Unity's Library compares. */
const COPY_FILES = 'while [ $# -gt 0 ]; do cp -pL --reflink=auto -- "$1" "$2" || exit 1; shift 2; done';
/** For each <n>/ given: every file of its lower sides (l<n>/<path>), then of the merged view (m<n>/<path>). Lower first,
 *  so a file added below in between is never taken for one the run deleted. "end" says the list is whole. */
const LIST_FILES = 'for d; do n=${d##*/}; for l in top low; do [ -L "$d/$l" ] || continue; find -H "$d/$l" ! -type d -printf "l$n/%P\\0" || exit 1; done;'
  + ' find "$d/mnt" ! -type d -printf "m$n/%P\\0" || exit 1; done; printf "end\\0"';

export class PrivateAssets {
  /** Layers of runs in flight, by results folder. */
  private readonly live = new Map<string, string>();
  /** Layers whose files were handed over but that could not be erased yet. */
  private readonly spent = new Set<string>();
  /** What the last boot's recovery handed over, until its results are written. */
  private recovered: Array<{ run: RunRecord; handover: ArtHandover; claimed: boolean }> = [];
  private sweptAt: number | null = null;
  private sweeping = false;

  constructor(private readonly deps: PrivateAssetsDeps) {}

  has(resultsDir: string): boolean { return this.live.has(resultsDir); }

  /** Makes the run's layer and proves it mounts. A run without it must not start, so any failure is a refusal. */
  async open(run: { id: string; resultsDir: string; project: string; keep: boolean }, mounts: AssetMount[]): Promise<{ ok: true; value: ArtLayer } | { ok: false; reason: string }> {
    let dir = '';
    try {
      dir = this.newDir(run.resultsDir);
      this.live.set(run.resultsDir, dir);
      const entries: LayerEntry[] = mounts.map((m) => ({
        rel: relative(run.project, m.dst),
        lowers: (m.over && !m.file ? [m.dst, m.src] : [m.src]).map((p) => identity(p) ?? ''),
        ...(m.file ? { sha: '' } : {})
      }));
      const record: RunRecord = { hive: this.deps.hive() ?? '', id: run.id, resultsDir: run.resultsDir, resultsReal: fs.realpathSync(run.resultsDir), keep: run.keep, entries };
      this.write(dir, record);
      const copies: string[] = [];
      mounts.forEach((m, i) => {
        const at = join(dir, String(i));
        fs.mkdirSync(at);
        if (m.file) { copies.push(m.src, join(at, 'file')); return; }
        fs.symlinkSync(m.src, join(at, 'low'));
        if (m.over) fs.symlinkSync(m.dst, join(at, 'top'));
        for (const n of ['upper', 'work', 'mnt']) fs.mkdirSync(join(at, n));
      });
      for (let i = 0; i < copies.length; i += COPY_BATCH * 2) {
        const copied = await exec('sh', ['-c', COPY_FILES, 'sh', ...copies.slice(i, i + COPY_BATCH * 2)]);
        if (copied.code !== 0) throw new Error(`could not copy a loose file (${copied.err || `exit ${copied.code}`})`);
      }
      for (const [i, e] of entries.entries()) if (e.sha !== undefined) e.sha = await fileHash(join(dir, String(i), 'file'));
      this.write(dir, record);
      const overlays = overlaysOf(dir, entries);
      if (overlays.length) {
        const probe = withOverlays(overlays, 'true', []);
        const { code, err } = await exec(probe.file, probe.args);
        if (code !== 0) throw new Error(`could not mount it (${err || `exit ${code}`})`);
      }
      return { ok: true, value: { overlays, binds: mounts.map((m, i) => ({ src: join(dir, String(i), m.file ? 'file' : 'mnt'), dst: m.at ?? m.dst })) } };
    } catch (e) {
      this.live.delete(run.resultsDir);
      if (dir) await this.erase(dir);
      return { ok: false, reason: `${ASSET_OVERLAY_PREFIX}the run could not get its private copy of the main checkout's gitignored art, so it was not started: ${message(e)}` };
    }
  }

  /** Ends a run's layer: hands its changed files over (an agent run) and erases it. Never throws; a handover that fails
   *  keeps the layer and names it. Nothing to do for a run without one. */
  async settle(resultsDir: string): Promise<ArtHandover> {
    const dir = this.live.get(resultsDir);
    if (!dir) return {};
    const out = await this.settleDir(dir);
    this.live.delete(resultsDir);
    return out;
  }

  /** At boot, before any result is written: settles each layer the last Camp left. `alive` is asked per results folder;
   *  a live run's layer is taken over instead. */
  async recover(alive: (resultsDir: string) => boolean): Promise<void> {
    for (const { dir, run } of this.leftovers()) {
      if (run.keptAt !== undefined) continue;
      if (alive(run.resultsDir)) this.live.set(run.resultsDir, dir);
      else this.recovered.push({ run, handover: await this.settleDir(dir), claimed: false });
    }
  }

  /** Any layer the last Camp left, so a boot without one stays in its first tick. */
  hasLeftovers(): boolean { return this.leftovers().length > 0; }

  /** What recovery handed over for a run, by its own results folder or by the request it ran: a request filed again
   *  under a finished run's id ran in <id>-2, and its recovery result goes to <id>-3. */
  recoveredFor(id: string, resultsDir: string): ArtHandover {
    const hits = this.recovered.filter(({ run }) => run.resultsDir === resultsDir || run.id === id);
    for (const h of hits) h.claimed = true;
    return hits.at(-1)?.handover ?? {};
  }

  /** The recovered handovers no result named, for a mail of their own. */
  takeUnclaimed(): Array<{ id: string; handover: ArtHandover }> {
    const left = this.recovered.filter((r) => !r.claimed && Object.keys(r.handover).length > 0).map(({ run, handover }) => ({ id: run.id, handover }));
    this.recovered = [];
    return left;
  }

  /** Once an hour: settles layers no run owns any more and drops the files of handovers that failed over KEPT_LAYER_DAYS ago. */
  async sweepIfDue(alive: (resultsDir: string) => boolean): Promise<void> {
    const now = this.deps.now();
    if (this.sweeping || (this.sweptAt !== null && now - this.sweptAt < SWEEP_EVERY_MS)) return;
    this.sweeping = true;
    this.sweptAt = now;
    try {
      const inFlight = new Set(this.live.values());
      for (const { dir, run } of this.leftovers()) {
        if (inFlight.has(dir) || [...this.live.values()].includes(dir)) continue;
        if (run.keptAt !== undefined) { if (now - run.keptAt > KEPT_LAYER_DAYS * DAY_MS) await this.erase(dir); continue; }
        if (alive(run.resultsDir)) continue;
        this.recovered.push({ run, handover: await this.settleDir(dir), claimed: false });
      }
    } finally { this.sweeping = false; }
  }

  /** Where new layers go. Under the results root when it can be used, as for the results themselves. */
  private root(): string {
    const scratch = this.deps.resultsRoot();
    if (scratch) {
      try {
        const root = join(scratch, LAYERS);
        fs.mkdirSync(root, { recursive: true });
        return fs.realpathSync(root);
      } catch { /* not mounted: use the hive */ }
    }
    const hive = this.deps.hive();
    if (!hive) throw new Error('hive disabled');
    const root = join(hive, HIVE_LAYERS);
    fs.mkdirSync(root, { recursive: true });
    return fs.realpathSync(root);
  }

  /** A folder of its own: a kept layer of an earlier run may hold the plain name. */
  private newDir(resultsDir: string): string {
    const base = join(this.root(), createHash('sha1').update(resultsDir).digest('hex').slice(0, 16));
    for (let n = 1; ; n++) {
      const dir = n === 1 ? base : `${base}-${n}`;
      try { fs.mkdirSync(dir); return dir; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
  }

  /** Every layer of this hive on disk. A folder without a run.json is what an interrupted erase left. */
  private leftovers(): Array<{ dir: string; run: RunRecord }> {
    const hive = this.deps.hive();
    const scratch = this.deps.resultsRoot();
    if (!hive) return [];
    const out: Array<{ dir: string; run: RunRecord }> = [];
    for (const root of [...(scratch ? [join(scratch, LAYERS)] : []), join(hive, HIVE_LAYERS)]) {
      for (const n of names(root)) {
        const dir = join(root, n);
        const run = this.read(dir);
        if (run?.hive === hive) out.push({ dir, run });
        else if (!run) { try { fs.rmdirSync(dir); } catch { /* not empty: not one of ours */ } }
      }
    }
    return out;
  }

  private read(dir: string): RunRecord | null {
    try {
      const r = JSON.parse(fs.readFileSync(join(dir, 'run.json'), 'utf8')) as RunRecord;
      return typeof r.resultsDir === 'string' && Array.isArray(r.entries) ? r : null;
    } catch { return null; }
  }

  private write(dir: string, run: RunRecord): void {
    const tmp = join(dir, 'run.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(run) + '\n');
    fs.renameSync(tmp, join(dir, 'run.json'));
  }

  private async settleDir(dir: string): Promise<ArtHandover> {
    let run = this.read(dir);
    try {
      if (!run) throw new Error('its run.json cannot be read');
      const out = run.keep && !this.spent.has(dir) ? await this.handOver(dir, run) : {};
      await this.erase(dir);
      return out;
    } catch (e) {
      this.deps.log({ kind: 'unity-private-assets-kept', id: run?.id, dir, reason: message(e) });
      for (const n of names(dir)) unlockWork(join(dir, n)); // so the agent can read all of it
      run = this.read(dir);
      try { if (run) this.write(dir, { ...run, keptAt: this.deps.now() }); } catch { /* a full disk: the sweep tries again */ }
      return { privateAssetsKept: dir };
    }
  }

  /** Moves what the run changed to its results folder. Each step can be repeated by the next Camp. */
  private async handOver(dir: string, run: RunRecord): Promise<ArtHandover> {
    const out = join(dir, 'out');
    if (run.handover && !present(out)) return this.handedOver(run, run.handover); // the rename was the last step done
    if (fs.realpathSync(run.resultsDir) !== run.resultsReal) throw new Error(`results folder ${run.resultsDir} moved`);
    let { deletionsUnknown } = run;
    if (!run.handover) {
      const deleted = await this.deletedFiles(dir, run);
      if (deleted === null) deletionsUnknown = true;
      for (const [i, e] of run.entries.entries()) await this.gather(join(dir, String(i)), e, out);
      // A folder made again hides its old files: one gathered before a Camp exit is no deletion.
      const gone = deleted?.filter((p) => !present(join(out, p))) ?? [];
      if (gone.length) {
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(join(out, DELETED_LIST), gone.sort().join('\n') + '\n');
      }
      if (!present(out)) return deletionsUnknown ? { deletionsUnknown } : {};
    }
    // The agent can write its results folder: take a name nothing holds, and never follow what is there.
    let handover = HANDOVER;
    for (let n = 2; present(join(run.resultsReal, handover)); n++) handover = `${HANDOVER}-${n}`;
    const next: RunRecord = { ...run, handover, ...(deletionsUnknown ? { deletionsUnknown } : {}) };
    this.write(dir, next);
    await fs.promises.rename(out, join(run.resultsReal, handover));
    return this.handedOver(next, handover);
  }

  private handedOver(run: RunRecord, name: string): ArtHandover {
    return { privateAssets: join(run.resultsDir, name), ...(run.deletionsUnknown ? { deletionsUnknown: true } : {}) };
  }

  /** The project paths of the lower files the run deleted, or null when they cannot be told for certain: a list that is
   *  cut short, or lower folders that are not the ones the run had, would name files nobody deleted. */
  private async deletedFiles(dir: string, run: RunRecord): Promise<string[] | null> {
    const at = (i: number): string => join(dir, String(i));
    const touched = run.entries.flatMap((e, i) => (e.sha === undefined && names(join(at(i), 'upper')).length ? [i] : []));
    if (!touched.length) return [];
    const same = (i: number): boolean => {
      const { lowers } = run.entries[i];
      return (lowers.length > 1 ? ['top', 'low'] : ['low']).every((n, k) => identity(join(at(i), n)) === lowers[k]);
    };
    if (!touched.every(same)) return null;
    const list = withOverlays(touched.map((i) => overlayOf(dir, i, run.entries[i].lowers.length)), 'sh', ['-c', LIST_FILES, 'sh', ...touched.map(at)]);
    const { code, out } = await exec(list.file, list.args);
    const tokens = out.split('\0');
    if (code !== 0 || tokens.pop() !== '' || tokens.pop() !== 'end' || !touched.every(same)) return null;
    const merged = new Set(tokens.filter((t) => t.startsWith('m')).map((t) => t.slice(1)));
    const missing = new Set(tokens.filter((t) => t.startsWith('l') && !merged.has(t.slice(1))).map((t) => t.slice(1)));
    return [...missing].flatMap((t) => {
      const cut = t.indexOf('/');
      const [i, path] = [Number(t.slice(0, cut)), t.slice(cut + 1)];
      // Gone below too: the main checkout or the checkout dropped it meanwhile, not the run.
      return ['top', 'low'].some((n) => present(join(at(i), n, path))) ? [join(run.entries[i].rel, path)] : [];
    });
  }

  /** Moves the files one mount changed into `out`, at their project paths. */
  private async gather(at: string, e: LayerEntry, out: string): Promise<void> {
    const move = async (from: string, rel: string): Promise<void> => {
      const to = join(out, rel);
      await fs.promises.mkdir(join(to, '..'), { recursive: true });
      await fs.promises.rename(from, to);
    };
    if (e.sha !== undefined) {
      const copy = join(at, 'file');
      // No hash yet: Camp died before this run started.
      if (e.sha && present(copy) && (await fileHash(copy)) !== e.sha) await move(copy, e.rel);
      return;
    }
    const walk = async (from: string, rel: string): Promise<void> => {
      for (const d of await fs.promises.readdir(from, { withFileTypes: true })) {
        const p = join(from, d.name);
        if (d.isDirectory()) { await walk(p, join(rel, d.name)); continue; }
        // The overlay's mark for a deleted file.
        if (d.isCharacterDevice() && fs.lstatSync(p).rdev === 0) continue;
        await move(p, join(rel, d.name));
      }
    };
    await walk(join(at, 'upper'), e.rel);
  }

  /** Removes a layer, run.json last. A failure leaves the rest to the sweep. */
  private async erase(dir: string): Promise<void> {
    this.spent.add(dir);
    try {
      for (const n of names(dir)) {
        if (n === 'run.json') continue;
        unlockWork(join(dir, n));
        await removeTree(join(dir, n));
      }
      fs.rmSync(join(dir, 'run.json'), { force: true });
      fs.rmdirSync(dir);
      this.spent.delete(dir);
    } catch (e) { this.deps.log({ kind: 'unity-private-assets-not-erased', dir, reason: message(e) }); }
  }
}

/** What the broker uses of it, so a test on a fake disk can stand in for the overlays. */
export type ArtLayers = Pick<PrivateAssets, keyof PrivateAssets>;
