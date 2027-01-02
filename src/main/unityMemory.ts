/** Admission by expected memory: the runs in unity.slice share one limit, so a run starts only when what it is
 *  expected to hold fits beside the live ones. Held memory is anon plus shmem, not memory.peak: peak counts page
 *  cache the kernel drops under pressure, so a build that reads a large Library would look as big as its limit. */
import { execFile } from './childProcess';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentScopeAvailable } from './agentScope';
import { UNITY_SLICE, unitySliceLimits, unitySliceProperties, type UnitySliceLimits, type UnitySliceSettings } from './unitySlice';

export const UNITY_EXPECTED_GB_DEFAULT = 5;
export const UNITY_EXPECTED_GB_HEAVY_DEFAULT = 11;
export const UNITY_MEMORY_HISTORY_RUNS_DEFAULT = 10;
export const UNITY_MEMORY_MAX_PASSES_DEFAULT = 2;
/** How long a merge gate may wait for memory before a live agent run is stopped for it. Outside the bounds the
 *  default applies: the upper one is under the gate request's own deadline. */
export const UNITY_GATE_WAIT_MINUTES_DEFAULT = 5;
export const UNITY_GATE_WAIT_MINUTES_MIN = 1;
export const UNITY_GATE_WAIT_MINUTES_MAX = 40;
export const UNITY_MEMORY_HISTORY_FILE = 'unity-memory-history.json';
/** Every reason this module gives starts so; the broker tells a memory wait from any other by it. */
export const UNITY_MEMORY_WAIT = 'unity memory: ';
/** Every OOM reason starts so; the repeat limit tells a memory kill from a failing exit by it. */
export const UNITY_OOM_REASON = 'ran out of its memory limit';
/** The run id of a merge gate's own run starts so. */
export const GATE_RUN_PREFIX = 'unity-preflight/';
const MS_PER_MIN = 60_000;
const GIB = 1024 ** 3;

export interface UnityMemorySettings extends UnitySliceSettings {
  expectedGb?: unknown; expectedHeavyGb?: unknown; historyRuns?: unknown; maxPasses?: unknown; gateWaitMinutes?: unknown;
}
export interface ScopeSample { heldBytes: number; peakBytes: number; oomKills: number }
export interface UnityCgroup {
  available(): boolean;
  read(unit: string): ScopeSample | null;
  sliceOomKills(): number | null;
  boundSlice(props: string[]): Promise<void>;
}
/** What owner.json keeps so an adopting Camp counts the run. */
export interface RunMemoryPlan { kind: string | null; expectedGb: number }
export interface RunMemory { peakGb?: number; heldPeakGb?: number; oomReason?: string }
export interface RunEnd { ok: boolean; code: number | null; signal?: string | null; ourKill: boolean }

interface MemoryDisk {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
}
export interface UnityMemoryDeps {
  cgroup: () => UnityCgroup | undefined;
  settings: () => UnityMemorySettings | undefined;
  availableGb: () => number | null;
  reserveGb: () => number;
  /** MemAvailable under which the low-memory guard kills Unity; a run must fit above it. */
  guardGb: () => number;
  root: () => string | null;
  disk: () => MemoryDisk;
  log: (row: Record<string, unknown>) => void;
  now: () => number;
}

interface LiveRun {
  plan: RunMemoryPlan;
  unit?: string;
  held: number;
  heldPeak: number;
  peak: number;
  oomKills: number;
  sliceOomAtStart: number;
  othersOomAtStart: number;
  alone: boolean;
  /** Sampled only since this Camp took it over. */
  adopted: boolean;
  /** Being stopped for a merge gate: its memory counts as free while it dies. */
  stopping?: boolean;
}
interface Waiter { id: string; passes: number; holding: boolean; gateGb?: number; since: number }

const positive = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);
const whole = (v: unknown, min: number, fallback: number): number => (Number.isInteger(v) && (v as number) >= min ? (v as number) : fallback);
const gb = (n: number): string => n.toFixed(1);
const round1 = (bytes: number): number => Math.round((bytes / GIB) * 10) / 10;

/** Game plus executeMethod; test runs by platform. Null when the project names no product. */
export function unityMemoryKind(projectSettings: string, method: unknown, args: unknown): string | null {
  const field = (name: string): string => new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, 'm').exec(projectSettings)?.[1] ?? '';
  const product = field('productName');
  if (!product) return null;
  const list = Array.isArray(args) ? args : [];
  const platform = list[list.indexOf('-testPlatform') + 1];
  const what = list.includes('-runTests')
    ? `test:${list.includes('-testPlatform') ? String(platform) : 'EditMode'}`
    : typeof method === 'string' && method ? method : 'batch';
  return `${field('companyName')}/${product}|${what}`;
}

export class UnityMemory {
  private readonly live = new Map<string, LiveRun>();
  /** Request files refused for memory, oldest refusal first. */
  private readonly waiters = new Map<string, Waiter>();
  private history: Record<string, number[]> | null = null;
  private warned = false;
  /** OOM kills seen in runs' own scopes, so the slice's count is not blamed on a second run. */
  private claimedOoms = 0;

  constructor(private readonly deps: UnityMemoryDeps) {}

  limits(): UnitySliceLimits {
    return unitySliceLimits(this.deps.settings());
  }

  private cgroup(): UnityCgroup | null {
    const cg = this.deps.cgroup();
    if (!cg) return null;
    if (cg.available()) return cg;
    if (!this.warned) {
      this.warned = true;
      this.deps.log({ kind: 'unity-memory-unavailable', message: 'no systemd user scopes: Unity runs have no memory limit and none waits on expected memory' });
    }
    return null;
  }

  plan(project: string, method: unknown, args: unknown, heavy: boolean): RunMemoryPlan {
    let kind: string | null = null;
    try {
      kind = unityMemoryKind(this.deps.disk().readFileSync(join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8'), method, args);
    } catch { /* no settings file: the default applies */ }
    return { kind, expectedGb: this.expected(kind, heavy) };
  }

  private expected(kind: string | null, heavy: boolean): number {
    const s = this.deps.settings() ?? {};
    const seen = kind ? (this.load()[kind] ?? []).slice(-whole(s.historyRuns, 1, UNITY_MEMORY_HISTORY_RUNS_DEFAULT)) : [];
    if (seen.length) return Math.max(...seen);
    return heavy ? positive(s.expectedHeavyGb, UNITY_EXPECTED_GB_HEAVY_DEFAULT) : positive(s.expectedGb, UNITY_EXPECTED_GB_DEFAULT);
  }

  /** Why this request waits for memory, or null. Neither a gate run nor one stopped for a gate and requeued is held
   *  for an agent's reservation. A gate run waiting for memory holds it from its first refusal: its requester has a
   *  deadline. */
  waitReason(filePath: string, reqId: string, plan: () => RunMemoryPlan, gate: boolean, requeued = false): string | null {
    if (!this.cgroup()) return null;
    const maxPasses = whole(this.deps.settings()?.maxPasses, 0, UNITY_MEMORY_MAX_PASSES_DEFAULT);
    // With nothing live, a held request is short of memory no run will free: the others go on.
    if (!gate && !requeued && this.live.size) {
      for (const [file, w] of this.waiters) {
        if (!this.deps.disk().existsSync(file)) { this.waiters.delete(file); continue; }
        if (!w.holding || w.passes < maxPasses) continue;
        if (file === filePath) break;
        return `${UNITY_MEMORY_WAIT}held for ${w.id}, which newer runs have passed over ${w.passes} times; this one starts after it`;
      }
    }
    const mine = plan().expectedGb;
    const reason = this.shortage(mine, gate ? 0 : this.gateHeldGb());
    if (reason) {
      const w = this.waiters.get(filePath) ?? { id: reqId, passes: 0, holding: true, since: this.deps.now() };
      w.holding = true;
      if (gate) w.gateGb = mine;
      this.waiters.set(filePath, w);
    }
    return reason;
  }

  private gateHeldGb(): number {
    let held = 0;
    for (const [file, w] of this.waiters) {
      if (!this.deps.disk().existsSync(file)) this.waiters.delete(file);
      else if (w.holding) held += w.gateGb ?? 0;
    }
    return held;
  }

  /** The live agent runs to stop for a gate that has waited past the setting: the newest one that frees enough,
   *  else newest first until enough, else none. Adopted and gate runs are never candidates. */
  pickForGate(filePath: string, spared: (runId: string) => boolean): { runIds: string[]; waitedMin: number } | null {
    const w = this.waiters.get(filePath);
    if (!w || w.gateGb === undefined) return null;
    const set = this.deps.settings()?.gateWaitMinutes;
    const limit = typeof set === 'number' && set >= UNITY_GATE_WAIT_MINUTES_MIN && set <= UNITY_GATE_WAIT_MINUTES_MAX
      ? set : UNITY_GATE_WAIT_MINUTES_DEFAULT;
    const waitedMin = (this.deps.now() - w.since) / MS_PER_MIN;
    if (waitedMin <= limit) return null;
    const mine = w.gateGb;
    const gone = new Set<string>([...this.live].filter(([, run]) => run.stopping).map(([id]) => id));
    const fits = (also: string[]): boolean => !this.shortage(mine, 0, new Set([...gone, ...also]));
    // Stops already in flight are enough: wait for them.
    if (fits([])) return null;
    const newest = [...this.live].reverse()
      .filter(([id, run]) => !run.adopted && !run.stopping && !id.startsWith(GATE_RUN_PREFIX) && !spared(id))
      .map(([id]) => id);
    const one = newest.find((id) => fits([id]));
    let runIds = one ? [one] : [];
    if (!one) {
      const enough = newest.findIndex((_, i) => fits(newest.slice(0, i + 1)));
      runIds = newest.slice(0, enough + 1);
    }
    return runIds.length ? { runIds, waitedMin: Math.round(waitedMin) } : null;
  }

  markStopping(runId: string): void {
    const run = this.live.get(runId);
    if (run) run.stopping = true;
  }

  /** A request that left the queue for good: a later one of the same name starts its own wait. */
  forget(filePath: string): void {
    this.waiters.delete(filePath);
  }

  /** gone: runs counted as already ended, so what they hold is available again. */
  private shortage(mine: number, gateGb: number, gone: ReadonlySet<string> = new Set()): string | null {
    let expected = 0;
    let unclaimed = 0;
    let freed = 0;
    let live = 0;
    for (const [id, run] of this.live) {
      if (gone.has(id)) { freed += run.held / GIB; continue; }
      live++;
      expected += Math.max(run.plan.expectedGb, run.heldPeak / GIB);
      unclaimed += Math.max(0, run.plan.expectedGb - run.held / GIB);
    }
    const { maxGb } = this.limits();
    // With nothing live or held the sum is not asked: a run bigger than the slice still starts, alone.
    const beside = live > 0 || gateGb > 0;
    const forGate = gateGb ? `, ${gb(gateGb)} GB is held for the merge gate's waiting run` : '';
    if (beside && expected + gateGb + mine > maxGb) {
      return `${UNITY_MEMORY_WAIT}live runs expect ${gb(expected)} GB${forGate} and this one ${gb(mine)} GB, over the ${maxGb} GB unity.slice limit; it starts when a run ends`;
    }
    const reserve = this.deps.reserveGb();
    const measured = reserve > 0 ? this.deps.availableGb() : null;
    if (measured === null) return null;
    const available = measured + freed;
    const guard = this.deps.guardGb();
    // Alone, the reserve is not added on top, or a heavy run would wait forever on a busy desktop; the guard's line
    // is, or the run would push itself under it and be killed. A run is only stopped for a gate when the reserve
    // still fits without it, so none dies on a marginal estimate.
    if (!beside && !gone.size) {
      const need = Math.max(mine + guard, reserve);
      return available >= need ? null
        : `${UNITY_MEMORY_WAIT}MemAvailable ${gb(available)} GB is under the ${gb(need)} GB this run needs (${gb(mine)} GB expected, low-memory guard at ${gb(guard)} GB); it starts when memory frees`;
    }
    const floor = Math.max(reserve, guard);
    if (available - unclaimed - gateGb < mine + floor) {
      return `${UNITY_MEMORY_WAIT}MemAvailable ${gb(available)} GB less ${gb(unclaimed)} GB that live runs have yet to claim${forGate} is under ${gb(mine)} GB for this run plus the ${gb(floor)} GB reserve; it starts when memory frees`;
    }
    return null;
  }

  /** A request deferred for another reason reserves nothing until it is refused for memory again. */
  deferred(filePath: string, reason: string): void {
    const w = this.waiters.get(filePath);
    if (w && !reason.startsWith(UNITY_MEMORY_WAIT)) w.holding = false;
  }

  start(runId: string, plan: RunMemoryPlan, filePath?: string, adopted = false): void {
    if (filePath) this.waiters.delete(filePath);
    for (const w of this.waiters.values()) if (w.holding) w.passes++;
    for (const run of this.live.values()) run.alone = false;
    this.live.set(runId, {
      plan, adopted, held: 0, heldPeak: 0, peak: 0, oomKills: 0, alone: this.live.size === 0,
      sliceOomAtStart: this.deps.cgroup()?.sliceOomKills() ?? 0, othersOomAtStart: this.claimedOoms
    });
  }

  /** A run the Camp before a restart started, from its owner.json. */
  restore(runId: string, owner: unknown): void {
    const o = (owner ?? {}) as { memory?: Partial<RunMemoryPlan>; scopeUnit?: unknown };
    const kind = typeof o.memory?.kind === 'string' ? o.memory.kind : null;
    this.start(runId, { kind, expectedGb: positive(o.memory?.expectedGb, this.expected(kind, false)) }, undefined, true);
    const run = this.live.get(runId) as LiveRun;
    if (typeof o.scopeUnit === 'string') run.unit = o.scopeUnit;
    this.read(run);
  }

  /** The run's scope was spawned: sample it, and set the slice limits (on every run, since systemd drops
   *  runtime limits with its own restart; the scope's own bound holds if this fails). */
  attach(runId: string, unit: string): void {
    const cg = this.cgroup();
    if (!cg) return;
    const run = this.live.get(runId);
    if (run) run.unit = unit;
    cg.boundSlice(unitySliceProperties(this.limits()))
      .catch((e) => this.deps.log({ kind: 'unity-slice-limit-failed', unit, error: String(e) }));
  }

  sample(): void {
    for (const run of this.live.values()) this.read(run);
  }

  private read(run: LiveRun): void {
    const s = run.unit ? this.deps.cgroup()?.read(run.unit) : null;
    if (!s) return;
    run.held = s.heldBytes;
    run.heldPeak = Math.max(run.heldPeak, s.heldBytes);
    run.peak = Math.max(run.peak, s.peakBytes);
    if (s.oomKills > run.oomKills) {
      this.claimedOoms += s.oomKills - run.oomKills;
      run.oomKills = s.oomKills;
    }
  }

  end(runId: string, how: RunEnd): RunMemory {
    const run = this.live.get(runId);
    if (!run) return {};
    this.read(run);
    this.live.delete(runId);
    const oom = !how.ok && (run.oomKills > 0 || this.killedBySlice(run, how));
    const out: RunMemory = {
      ...(run.peak ? { peakGb: round1(run.peak) } : {}),
      ...(run.heldPeak ? { heldPeakGb: round1(run.heldPeak) } : {})
    };
    if (oom) {
      const peak = run.peak ? `peak ${gb(run.peak / GIB)} GB` : 'peak not sampled';
      out.oomReason = `${UNITY_OOM_REASON}: the kernel killed a process of this run for memory (${peak}; all Unity runs share ${this.limits().maxGb} GB in unity.slice)`;
    }
    // A failed or partly sampled run may have stopped early, so it can only raise what its kind expects. An OOM kill
    // shows the run needed at least what it was admitted with; memory.peak would add page cache up to the limit.
    const held = round1(run.heldPeak);
    const seen = oom ? Math.max(held, run.plan.expectedGb) : held;
    if (seen && (oom || (how.ok && !run.adopted) || seen > run.plan.expectedGb)) this.remember(run.plan.kind, seen);
    return out;
  }

  /** The scope of a killed run is often gone before it is read; the slice's count outlives it. */
  private killedBySlice(run: LiveRun, how: RunEnd): boolean {
    if (how.ourKill) return false;
    const now = this.deps.cgroup()?.sliceOomKills();
    if (now === null || now === undefined) return false;
    const grew = now >= run.sliceOomAtStart ? now - run.sliceOomAtStart : now;
    const unclaimed = grew - (this.claimedOoms - run.othersOomAtStart);
    return unclaimed > 0 && (run.alone || how.code === 137 || !!how.signal);
  }

  drop(runId: string): void {
    this.live.delete(runId);
  }

  private remember(kind: string | null, heldGb: number): void {
    if (!kind) return;
    try {
      const all = this.load();
      all[kind] = [...(all[kind] ?? []), heldGb].slice(-whole(this.deps.settings()?.historyRuns, 1, UNITY_MEMORY_HISTORY_RUNS_DEFAULT));
      const root = this.deps.root();
      if (root) this.deps.disk().writeFileSync(join(root, UNITY_MEMORY_HISTORY_FILE), JSON.stringify(all) + '\n', 'utf8');
    } catch (e) {
      console.error('[unity] memory history not saved:', e);
    }
  }

  private load(): Record<string, number[]> {
    if (this.history) return this.history;
    const all: Record<string, number[]> = {};
    try {
      const raw: unknown = JSON.parse(this.deps.disk().readFileSync(join(this.deps.root() ?? '', UNITY_MEMORY_HISTORY_FILE), 'utf8'));
      for (const [kind, runs] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
        if (Array.isArray(runs)) all[kind] = runs.filter((r): r is number => typeof r === 'number' && r > 0);
      }
    } catch { /* none yet */ }
    return (this.history = all);
  }
}

/** The user manager's cgroup, under which systemd puts unity.slice. */
function userServiceCgroup(): string {
  const own = readFileSync('/proc/self/cgroup', 'utf8').match(/^0::(.*?\/user@\d+\.service)/m)?.[1];
  const uid = process.getuid?.() ?? 0;
  return join('/sys/fs/cgroup', own ?? `/user.slice/user-${uid}.slice/user@${uid}.service`);
}

export function realUnityCgroup(
  readText: (path: string) => string = (p) => readFileSync(p, 'utf8'), base: () => string = userServiceCgroup
): UnityCgroup {
  const field = (text: string, name: string): number => Number(new RegExp(`^${name} (\\d+)`, 'm').exec(text)?.[1] ?? 0);
  const at = (...parts: string[]): string => readText(join(base(), UNITY_SLICE, ...parts));
  return {
    available: agentScopeAvailable,
    read: (unit) => {
      try {
        const stat = at(unit, 'memory.stat');
        return {
          heldBytes: field(stat, 'anon') + field(stat, 'shmem'),
          peakBytes: Number(at(unit, 'memory.peak')) || 0,
          oomKills: field(at(unit, 'memory.events'), 'oom_kill')
        };
      } catch { return null; }
    },
    sliceOomKills: () => {
      try { return field(at('memory.events'), 'oom_kill'); } catch { return null; }
    },
    boundSlice: (props) => new Promise((resolve, reject) => {
      execFile('systemctl', ['--user', 'set-property', '--runtime', UNITY_SLICE, ...props], { timeout: 5000 }, (err) => (err ? reject(err) : resolve()));
    })
  };
}
