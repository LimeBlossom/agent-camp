import { execFile, spawnSync } from './childProcess';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { delimiter, join } from 'path';
import { UNITY_SLICE, systemdGb, unitySliceLimits, type UnitySliceLimits } from './unitySlice';
import { fenceHost } from './hostFence';

/**
 * Linux only: start agent work in its own systemd scope under `agents.slice`, so the
 * camp UI (launched into `camp-ui.slice`) keeps CPU, IO and memory headroom when
 * agents load the machine. Children inherit the parent's cgroup, so without this every
 * agent would land in the UI's slice. Unity runs get their own slice, see unitySlice.ts.
 *
 * `systemd-run --scope` execs the command in place, so the pid node-pty or
 * child_process reports is the agent's own pid and kill/pgid logic is unchanged.
 */
export const AGENT_SLICE = 'agents.slice';

/**
 * Per-scope caps under the shared slice. Without them one agent's runaway (a self-exec loop
 * reached 3082 processes and 21 GB on 2026-12-08) fills the slice past its MemoryHigh, and the
 * kernel then throttles every agent in it, the Boss and its hooks included.
 * memoryHigh sits below the slice's 18G MemoryHigh so the runaway scope is throttled alone.
 */
export const AGENT_SCOPE_LIMITS = {
  tasksMax: 4096,
  memoryHigh: '8G',
  memoryMax: '10G'
} as const;

/** The systemd-run prefix, before the agent's own file and args. */
export function agentScopePrefix(slice = AGENT_SLICE): string[] {
  return [
    '--user', '--scope', '--quiet', '--collect', `--slice=${slice}`,
    `--property=TasksMax=${AGENT_SCOPE_LIMITS.tasksMax}`,
    `--property=MemoryHigh=${AGENT_SCOPE_LIMITS.memoryHigh}`,
    `--property=MemoryMax=${AGENT_SCOPE_LIMITS.memoryMax}`,
    '--'
  ];
}

/** A merge gate step: a named job scope with an agent's caps, but ahead of worker scopes (weight 100) for the CPU. */
export function gateScopePrefix(cpuWeight: number, unit: string, slice = AGENT_SLICE): string[] {
  return jobScopePrefix(unit, slice).flatMap((a) => (a === '--' ? [`--property=CPUWeight=${cpuWeight}`, '--'] : [a]));
}

export const UNITY_GAMING_LIMITS = {
  cpuQuota: '150%',
  memoryHigh: '6G',
  cpuWeight: '10'
} as const;

/** Properties of a live or newly spawned Unity scope: tight during gaming mode, else its normal bound. */
export function unityGamingProperties(gamingMode: boolean, limits: UnitySliceLimits = unitySliceLimits()): string[] {
  const max = `MemoryMax=${systemdGb(limits.maxGb)}`;
  return gamingMode
    ? [
        `CPUQuota=${UNITY_GAMING_LIMITS.cpuQuota}`,
        `MemoryHigh=${parseInt(UNITY_GAMING_LIMITS.memoryHigh, 10) < limits.highGb ? UNITY_GAMING_LIMITS.memoryHigh : systemdGb(limits.highGb)}`,
        max,
        `CPUWeight=${UNITY_GAMING_LIMITS.cpuWeight}`
      ]
    : ['CPUQuota=', `MemoryHigh=${systemdGb(limits.highGb)}`, max, 'CPUWeight=100'];
}

/** Named systemd-run prefix for a Unity broker run: always memory-bound, CPU-quotaed only while gamingMode is active. */
export function unityScopePrefix(unit: string, gamingMode: boolean, limits?: UnitySliceLimits, slice = UNITY_SLICE): string[] {
  const props = unityGamingProperties(gamingMode, limits).filter((p) => !p.endsWith('=') && (gamingMode || !p.startsWith('CPUWeight='))).map((p) => `--property=${p}`);
  return ['--user', '--scope', '--quiet', '--collect', `--slice=${slice}`, `--unit=${unit}`, ...props, '--'];
}

/** Unit name (without `.scope`) of the scope a Camp-run job lives in; derivable, so a restarted Camp can kill what it left. */
export function jobScopeUnit(agentId: string, jobId: string): string {
  return `camp-job-${agentId}-${jobId}`.replace(/[^A-Za-z0-9:_.\\-]/g, '-');
}

/** The scope of a Camp-run job: named so it can be killed whole, capped like an agent, never inheriting Camp's cgroup. */
export function jobScopePrefix(unit: string, slice = AGENT_SLICE): string[] {
  return agentScopePrefix(slice).flatMap((a) => (a === '--' ? [`--unit=${unit}`, '--'] : [a]));
}

/** Run (file, args) in a named job scope at background priority; null when scopes are unavailable. */
export function inJobScope(unit: string, file: string, args: string[]): { file: string; args: string[] } | null {
  if (!agentScopeAvailable()) return null;
  const inner = wrapForBackgroundPriority(file, args, backgroundPriorityTools());
  return { file: 'systemd-run', args: [...jobScopePrefix(unit), inner.file, ...inner.args] };
}

const SCOPE_KILL_TIMEOUT_MS = 5000;
const scopeKillArgs = (unit: string): string[] => ['--user', 'kill', '--signal=SIGKILL', `${unit}.scope`];

/** SIGKILL every process in the job's scope, reparented or setsid'd ones included. A no-op when the scope is gone. */
export function killJobScope(unit: string): void {
  if (process.platform !== 'linux') return;
  try { spawnSync('systemctl', scopeKillArgs(unit), { timeout: SCOPE_KILL_TIMEOUT_MS, stdio: 'ignore' }); } catch { /* no systemd */ }
}

/** killJobScope without blocking Camp's main thread; never rejects. */
export function killJobScopeAsync(unit: string): Promise<void> {
  if (process.platform !== 'linux') return Promise.resolve();
  return new Promise((resolve) => { execFile('systemctl', scopeKillArgs(unit), { timeout: SCOPE_KILL_TIMEOUT_MS }, () => resolve()); });
}

/** Rewrite (file, args) to run inside an agent scope; unchanged when `enabled` is false. */
export function wrapForAgentScope(
  file: string, args: string[], enabled: boolean, systemdRun = 'systemd-run'
): { file: string; args: string[] } {
  if (!enabled) return { file, args };
  return { file: systemdRun, args: [...agentScopePrefix(), file, ...args] };
}

let probed: boolean | null = null;

/** True when a user scope can actually be created here: Linux, systemd-run present,
 *  the user manager reachable. Probed once per app run; `MD_NO_AGENT_SCOPE=1` turns it off. */
export function agentScopeAvailable(): boolean {
  if (probed !== null) return probed;
  if (process.platform !== 'linux' || process.env.MD_NO_AGENT_SCOPE === '1') {
    probed = false;
    return probed;
  }
  try {
    const r = spawnSync('systemd-run', [...agentScopePrefix(), 'true'], { timeout: 5000, stdio: 'ignore' });
    probed = r.status === 0;
  } catch {
    probed = false;
  }
  if (!probed) console.warn('[agentScope] systemd-run unavailable; agents run in the app\'s own cgroup.');
  return probed;
}

/**
 * CPU and IO priority for hive jobs nobody waits on, so Lime's games, editor and desktop
 * win contention while idle cores still go to agents. Set at spawn because `ulimit -e`
 * is 0 on a typical Linux host: an unprivileged process can lower priority but never raise it.
 * `nice` is relative (an agent's own children land at 19). ioClass 3 = idle: the mq-deadline
 * scheduler ignores the levels inside best-effort, so only a lower class yields the disk. On a busy disk each
 * idle read waits up to prio_aging_expire (10 s), so only work that nobody waits on belongs here.
 * Never a negative nice or ioClass 1 (realtime).
 */
export const BACKGROUND_PRIORITY = { nice: 10, ioClass: 3 } as const;

/**
 * Camp's own package build and every merge gate step: low CPU priority, normal disk class. The idle class made it 1.6x slower on a
 * loaded disk (330 s vs 204 s, 235 s vs 149 s), and a build killed at its time bound leaves every merged fix uninstalled. */
export const BUILD_PRIORITY = { nice: 10, ioClass: 2 } as const;

/** An agent CLI and what its turns run: low CPU priority, normal disk class. Starting a CLI takes hundreds of page reads. In the
 *  idle class on a busy disk no agent, the Boss included, started within the 3 minute limit, and each was restarted into the same wait. */
export const AGENT_PRIORITY = { nice: 10, ioClass: 2 } as const;

/** The agy quota probe: a short run judged by how fast agy draws. The idle disk class held its first screen back
 *  up to 14.3 s against 0.4 s, and longer waits ended the probe with nothing read. */
export const AGY_PROBE_PRIORITY = { nice: 10, ioClass: 2 } as const;

export interface SpawnPriority { nice: number; ioClass: number }

export interface PriorityTools { nice: string | null; ionice: string | null }

export function backgroundPriorityPrefix(tools: PriorityTools, p: SpawnPriority = BACKGROUND_PRIORITY): string[] {
  return [
    ...(tools.nice ? [tools.nice, '-n', String(p.nice)] : []),
    ...(tools.ionice ? [tools.ionice, '-c', String(p.ioClass)] : [])
  ];
}

/** Rewrite (file, args) to run at background priority; unchanged when neither tool exists. */
export function wrapForBackgroundPriority(
  file: string, args: string[], tools: PriorityTools, priority: SpawnPriority = BACKGROUND_PRIORITY
): { file: string; args: string[] } {
  const prefix = backgroundPriorityPrefix(tools, priority);
  if (prefix.length === 0) return { file, args };
  return { file: prefix[0], args: [...prefix.slice(1), file, ...args] };
}

/** Agent scope outermost, then priority, then the command; nice and ionice exec in place. */
export function wrapAgentCommand(
  file: string, args: string[], opts: { scope: boolean; tools: PriorityTools; priority?: SpawnPriority }
): { file: string; args: string[] } {
  const inner = wrapForBackgroundPriority(file, args, opts.tools, opts.priority);
  return wrapForAgentScope(inner.file, inner.args, opts.scope);
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let priorityTools: PriorityTools | null = null;

/** nice/ionice found on PATH, probed once; none on Windows or with `MD_NO_BACKGROUND_PRIORITY=1`. */
export function backgroundPriorityTools(): PriorityTools {
  if (process.platform === 'win32' || process.env.MD_NO_BACKGROUND_PRIORITY === '1') return { nice: null, ionice: null };
  if (priorityTools === null) {
    priorityTools = { nice: onPath('nice'), ionice: process.platform === 'linux' ? onPath('ionice') : null };
    if (!priorityTools.nice || !priorityTools.ionice) {
      console.warn(`[agentScope] background priority partial: nice=${priorityTools.nice ?? 'missing'} ionice=${priorityTools.ionice ?? 'missing'}`);
    }
  }
  return priorityTools;
}

/** wrapForBackgroundPriority with the live probe, for heavy jobs outside an agent scope. */
export function inBackgroundPriority(file: string, args: string[]): { file: string; args: string[] } {
  return wrapForBackgroundPriority(file, args, backgroundPriorityTools());
}

/** Camp's package build and merge gate steps at BUILD_PRIORITY, with the live probe. */
export function inBuildPriority(file: string, args: string[]): { file: string; args: string[] } {
  return wrapForBackgroundPriority(file, args, backgroundPriorityTools(), BUILD_PRIORITY);
}

/** Agent scope plus the priority the caller names, with the live probes. */
export function inAgentScope(file: string, args: string[], priority: SpawnPriority): { file: string; args: string[] } {
  return wrapAgentCommand(file, args, { scope: agentScopeAvailable(), tools: backgroundPriorityTools(), priority });
}

/** A gate step's command and the scope to kill when it ends; `unit` is null when scopes are unavailable. */
export interface GateCommand { file: string; args: string[]; unit: string | null }

/** The merge gate's own scope at BUILD_PRIORITY, with the live probes. Run it with execGateJob (gateJob.ts), which kills the scope. */
export function inGateScope(file: string, args: string[], cpuWeight: number): GateCommand {
  const low = wrapForBackgroundPriority(file, args, backgroundPriorityTools(), BUILD_PRIORITY);
  // A gate runs the unmerged branch. The fence goes inside the scope: systemd-run needs the user bus it hides.
  const inner = fenceHost(low.file, low.args);
  if (!agentScopeAvailable()) return { ...inner, unit: null };
  const unit = jobScopeUnit('gate', randomBytes(8).toString('hex'));
  return { file: 'systemd-run', args: [...gateScopePrefix(cpuWeight, unit), inner.file, ...inner.args], unit };
}

/** Named Unity scope plus the agent priority (a starved run holds one of the few Unity slots, and the merge gate waits for one), with memory bounds (tighter in gaming mode). */
export function inUnityScope(
  unit: string, gamingMode: boolean, file: string, args: string[], limits?: UnitySliceLimits
): { file: string; args: string[]; scoped: boolean } {
  // Unity runs the project's own code. Fenced inside the scope, as a gate step is. The fence sees the bwrap itself,
  // not the priority wrapper: on its fallback it adds its covers to that bwrap.
  const fenced = fenceHost(file, args);
  const inner = wrapForBackgroundPriority(fenced.file, fenced.args, backgroundPriorityTools(), AGENT_PRIORITY);
  if (!agentScopeAvailable()) return { ...inner, scoped: false };
  return { file: 'systemd-run', args: [...unityScopePrefix(unit, gamingMode, limits), inner.file, ...inner.args], scoped: true };
}
