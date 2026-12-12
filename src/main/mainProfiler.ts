/**
 * Stall-triggered sampling profile of Camp's own main thread (card 2281). The stall probe can
 * time only the runs it wraps, and the agent jail cannot see Camp's PIDs to attach a profiler,
 * so when a heartbeat gap shows the main thread stalling, Camp samples itself for the next
 * PROFILE_DURATION_MS, keeps the raw .cpuprofile under userData, and logs a 'main-profile' row
 * naming the hot functions. A gap is only seen once it has ended, so the capture covers the work
 * that follows the stall (a recurring stall lands in it), never the stall itself; the row's
 * reason says "after heartbeat gap" for that reason. Sampling all the time to cover the gap would
 * put back the idle cost card 2281 removed.
 */
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** A heartbeat gap at least this long starts a capture. */
export const PROFILE_TRIGGER_GAP_MS = 1_000;
/** How long one capture samples. */
export const PROFILE_DURATION_MS = 60_000;
/** At most one capture per this long, counted from the start of the last one. */
export const PROFILE_COOLDOWN_MS = 3_600_000;
/** The newest this many .cpuprofile files stay on disk. */
export const PROFILE_KEEP = 6;
/** Sampling interval handed to V8, in microseconds. */
const SAMPLING_INTERVAL_US = 1_000;
/** Entries kept per list in the summary row. */
const SUMMARY_TOP = 20;
const PROFILE_FILE = /^main-.*\.cpuprofile$/;
const NOT_WORK = new Set(['(idle)', '(root)']);
const GC = '(garbage collector)';
const NODES_CHUNK = 500;
const SAMPLES_CHUNK = 10_000;
const yieldTurn = (): Promise<void> => new Promise((r) => setImmediate(r));

interface CallFrame { functionName: string; url: string; lineNumber: number }
interface ProfileNode { id: number; callFrame: CallFrame; children?: number[] }
export interface CpuProfile { nodes: ProfileNode[]; startTime: number; endTime: number; samples?: number[]; timeDeltas?: number[] }

export interface ProfileEntry { fn: string; at: string; ms: number; pct: number }
export interface ProfileSummary {
  sampledMs: number;
  busyMs: number;
  busyPct: number;
  gcMs: number;
  /** Where the samples landed. */
  self: ProfileEntry[];
  /** Every function on the sampled stack, counted once per sample. */
  inclusive: ProfileEntry[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Self and inclusive time per function, longest first (ties by name); idle and root are not work. */
export function summarizeProfile(profile: CpuProfile, top = SUMMARY_TOP): ProfileSummary {
  const byId = new Map<number, ProfileNode>();
  const parent = new Map<number, number>();
  const nodeKey = new Map<number, { fn: string; at: string; id: string }>();
  for (const n of profile.nodes) {
    byId.set(n.id, n);
    const fn = n.callFrame.functionName || '(anonymous)';
    const at = n.callFrame.url ? `${basename(n.callFrame.url)}:${n.callFrame.lineNumber + 1}` : '';
    nodeKey.set(n.id, { fn, at, id: `${fn}@${at}` });
    for (const c of n.children ?? []) parent.set(c, n.id);
  }
  const self = new Map<string, { fn: string; at: string; us: number }>();
  const inclusive = new Map<string, { fn: string; at: string; us: number }>();
  const add = (into: typeof self, k: { fn: string; at: string; id: string }, us: number): void => {
    const e = into.get(k.id) ?? { fn: k.fn, at: k.at, us: 0 };
    e.us += us;
    into.set(k.id, e);
  };
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  let sampledUs = 0;
  let busyUs = 0;
  let gcUs = 0;
  // Aggregate time per sampled leaf node first so ancestor chains are walked once per unique node, not once per sample.
  const nodeUs = new Map<number, number>();
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i];
    const us = Math.max(0, deltas[i] ?? 0);
    sampledUs += us;
    const leaf = nodeKey.get(id);
    if (!leaf || NOT_WORK.has(leaf.fn)) continue;
    busyUs += us;
    if (leaf.fn === GC) gcUs += us;
    nodeUs.set(id, (nodeUs.get(id) ?? 0) + us);
  }
  for (const [leafId, us] of nodeUs) {
    const leaf = nodeKey.get(leafId);
    if (!leaf) continue;
    add(self, leaf, us);
    const seen = new Set<string>();
    for (let cur: number | undefined = leafId; cur !== undefined && byId.has(cur); cur = parent.get(cur)) {
      const k = nodeKey.get(cur);
      if (!k || NOT_WORK.has(k.fn) || seen.has(k.id)) continue;
      seen.add(k.id);
      add(inclusive, k, us);
    }
  }
  const list = (m: typeof self): ProfileEntry[] => [...m.values()]
    .sort((a, b) => b.us - a.us || (a.fn < b.fn ? -1 : a.fn > b.fn ? 1 : 0))
    .slice(0, top)
    .map((e) => ({ fn: e.fn, at: e.at, ms: round1(e.us / 1000), pct: sampledUs ? round1((e.us / sampledUs) * 100) : 0 }));
  return {
    sampledMs: round1(sampledUs / 1000),
    busyMs: round1(busyUs / 1000),
    busyPct: sampledUs ? round1((busyUs / sampledUs) * 100) : 0,
    gcMs: round1(gcUs / 1000),
    self: list(self),
    inclusive: list(inclusive)
  };
}

/** Writes a V8 CpuProfile in small chunks with event-loop yields so serialization cannot stall the main thread. */
async function writeProfileJson(file: string, profile: CpuProfile): Promise<void> {
  const fh = await open(file, 'w');
  try {
    const writeArray = async (items: unknown[], chunkSize: number): Promise<void> => {
      await fh.write('[');
      for (let i = 0; i < items.length; i += chunkSize) {
        if (i > 0) await yieldTurn();
        const slice = items.slice(i, i + chunkSize).map((x) => JSON.stringify(x)).join(',');
        await fh.write(i === 0 ? slice : ',' + slice);
      }
      await fh.write(']');
    };
    const { nodes, samples, timeDeltas, ...rest } = profile;
    await fh.write('{');
    let sep = '';
    for (const [k, v] of Object.entries(rest)) {
      if (v === undefined) continue;
      await fh.write(`${sep}${JSON.stringify(k)}:${JSON.stringify(v)}`);
      sep = ',';
    }
    await fh.write(`${sep}"nodes":`);
    await writeArray(nodes ?? [], NODES_CHUNK);
    if (samples !== undefined) {
      await yieldTurn();
      await fh.write(',"samples":');
      await writeArray(samples, SAMPLES_CHUNK);
    }
    if (timeDeltas !== undefined) {
      await yieldTurn();
      await fh.write(',"timeDeltas":');
      await writeArray(timeDeltas, SAMPLES_CHUNK);
    }
    await fh.write('}');
  } finally {
    await fh.close();
  }
}

/** The node:inspector Session surface the profiler uses. */
export interface InspectorSession {
  post(method: string, params?: object | ((err: Error | null, result?: unknown) => void), cb?: (err: Error | null, result?: unknown) => void): void;
  disconnect(): void;
}

export interface MainProfileRow extends Omit<ProfileSummary, 'busyMs'> {
  kind: 'main-profile';
  reason: string;
  file: string;
}

export interface MainProfilerDeps {
  openSession: () => InspectorSession;
  now: () => number;
  dir: () => string;
  log: (row: MainProfileRow) => void;
  /** Runs fn after ms; fn settles once the profile is written and logged. */
  schedule: (fn: () => Promise<void>, ms: number) => void;
  durationMs?: number;
}

export class MainProfiler {
  private session: InspectorSession | null = null;
  private lastStart: number | null = null;

  constructor(private readonly deps: MainProfilerDeps) {}

  capturing(): boolean { return this.session !== null; }

  /** A heartbeat gap of `ms`: starts a capture when it is long enough and none ran within the cooldown. Never throws. */
  onGap(ms: number): boolean {
    if (ms < PROFILE_TRIGGER_GAP_MS || this.session) return false;
    const now = this.deps.now();
    if (this.lastStart !== null && now - this.lastStart < PROFILE_COOLDOWN_MS) return false;
    let session: InspectorSession;
    try { session = this.deps.openSession(); } catch { return false; }
    const prevLastStart = this.lastStart;
    this.session = session;
    this.lastStart = now;
    let failed = false;
    const abort = (): void => {
      failed = true;
      if (this.session === session) {
        this.close();
        this.lastStart = prevLastStart;
      }
    };
    const step = (method: string, params: object, next?: () => void): void => {
      if (failed || this.session !== session) return;
      try {
        session.post(method, params, (err) => {
          if (err) abort();
          else next?.();
        });
      } catch { abort(); }
    };
    step('Profiler.enable', {}, () => step('Profiler.setSamplingInterval', { interval: SAMPLING_INTERVAL_US }, () => step('Profiler.start', {})));
    if (failed) return false;
    const reason = `after heartbeat gap ${Math.round(ms)} ms`;
    try {
      this.deps.schedule(() => this.finish(session, reason, now), this.deps.durationMs ?? PROFILE_DURATION_MS);
    } catch { abort(); return false; }
    return true;
  }

  private close(): void {
    try { this.session?.disconnect(); } catch { /* already gone */ }
    this.session = null;
  }

  private async finish(session: InspectorSession, reason: string, startedAt: number): Promise<void> {
    if (this.session !== session) return;
    try {
      const profile = await new Promise<CpuProfile | null>((resolve) => {
        try {
          session.post('Profiler.stop', {}, (err, result) => resolve(err ? null : ((result as { profile?: CpuProfile })?.profile ?? null)));
        } catch { resolve(null); }
      });
      if (!profile || this.session !== session) return;
      await yieldTurn();
      const dir = this.deps.dir();
      await mkdir(dir, { recursive: true });
      const file = join(dir, `main-${startedAt}.cpuprofile`);
      await writeProfileJson(file, profile);
      await yieldTurn();
      const { busyMs: _busy, ...summary } = summarizeProfile(profile);
      this.deps.log({ kind: 'main-profile', reason, file, ...summary });
      await this.prune(dir);
    } catch { /* a failed capture is only a missing profile */ } finally {
      if (this.session === session) this.close();
    }
  }

  private async prune(dir: string): Promise<void> {
    const files = (await readdir(dir)).filter((f) => PROFILE_FILE.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - PROFILE_KEEP))) await rm(join(dir, f), { force: true });
  }
}

type GapSource = { onGap(listener: (ms: number) => void): () => void };
type MainProfilerInstall = { profiler: MainProfiler; dispose: () => void };
const installs = new WeakMap<GapSource, MainProfilerInstall>();

/**
 * Wires a MainProfiler to a StallProbe's gap stream; returns the profiler and an unsubscribe handle.
 * Once per probe: Camp's hive bootstrap can run more than once, and a second listener would open a
 * second session for the same gap, so a repeat call returns the install already wired.
 */
export function installMainProfiler(probe: GapSource, deps: MainProfilerDeps): MainProfilerInstall {
  const existing = installs.get(probe);
  if (existing) return existing;
  const profiler = new MainProfiler(deps);
  const unsubscribe = probe.onGap((ms) => profiler.onGap(ms));
  const install: MainProfilerInstall = {
    profiler,
    dispose: () => {
      unsubscribe();
      if (installs.get(probe) === install) installs.delete(probe);
    }
  };
  installs.set(probe, install);
  return install;
}
