/**
 * Host /proc process-tree inspection for agent background jobs (card 2282).
 *
 * When an agent's model turn ends or is interrupted, commands it launched
 * (e.g. a long export.py or bakehash.mjs) can keep running in its PTY's
 * process tree. This module walks /proc on Linux to report those live jobs
 * without double-counting nested children or flagging MCP servers that share
 * the PTY session's process group.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { readProcBytes, settle } from './procEnviron';
import type { AgentJob, AgentJobClearResult, AgentJobKillNotice } from '../shared/agentJobsView';

export interface ProcStatFull {
  pid: number;
  ppid: number;
  pgid: number;
  /** Session id; absent in hand-built entries, which then count as the parent's session. */
  sid?: number;
  state: string;
  starttimeTicks: number;
}

export interface ProcEntry extends ProcStatFull {
  argv: string[];
}

const DEFAULT_CLK_TCK = 100;

/**
 * Parse one `/proc/<pid>/stat` line. The comm field can contain spaces and `)`,
 * so fields are read after the last `)`: state(0) ppid(1) pgrp(2) session(3) ... starttime(19).
 */
export function parseProcStatFull(pid: number, stat: string): ProcStatFull | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  if (fields.length <= 19) return null;
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const sid = Number(fields[3]);
  const starttimeTicks = Number(fields[19]);
  if (!state || !Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(sid)) return null;
  if (!Number.isFinite(starttimeTicks) || starttimeTicks < 0) return null;
  return { pid, ppid, pgid, sid, state, starttimeTicks };
}

/** Split NUL-separated `/proc/<pid>/cmdline` bytes into argv, dropping trailing empty strings. */
export function parseProcCmdline(raw: Buffer | string): string[] {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (!text) return [];
  const parts = text.split('\0');
  while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Parse the system uptime in seconds (first float of `/proc/uptime`). */
export function parseProcUptime(raw: string): number | null {
  const first = raw.trim().split(/\s+/)[0];
  if (!first) return null;
  const sec = Number(first);
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
}

const INTERPRETERS = /^(python(\d+(\.\d+)*)?|node|nodejs|bash|sh|zsh|dash|perl|ruby|pwsh)$/;
const NODE_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const PYTHON_INLINE_FLAGS = new Set(['-c', '-m']);
const E_INLINE_FLAGS = new Set(['-e']);
const SHELL_INLINE_FLAGS = new Set(['-c']);
const PWSH_INLINE_FLAGS = new Set(['-c', '-Command']);
const NO_INLINE_FLAGS: ReadonlySet<string> = new Set();

/** Flags after which the interpreter runs inline code, so no script name follows. */
function interpreterInlineFlags(cmd: string): ReadonlySet<string> {
  if (cmd === 'node' || cmd === 'nodejs') return NODE_INLINE_FLAGS;
  if (cmd.startsWith('python')) return PYTHON_INLINE_FLAGS;
  if (cmd === 'ruby' || cmd === 'perl') return E_INLINE_FLAGS;
  if (cmd === 'pwsh') return PWSH_INLINE_FLAGS;
  return SHELL_INLINE_FLAGS;
}
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--title', '--inspect-port'
]);
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X']);
const RUBY_VALUE_FLAGS = new Set(['-r', '-I', '-E']);
const SHELL_VALUE_FLAGS = new Set(['-o', '-O']);
const NO_VALUE_FLAGS: ReadonlySet<string> = new Set();

/** Interpreter flags whose next argv entry is the flag's value, not the script. */
function interpreterValueFlags(cmd: string): ReadonlySet<string> {
  if (cmd === 'node' || cmd === 'nodejs') return NODE_VALUE_FLAGS;
  if (cmd.startsWith('python')) return PYTHON_VALUE_FLAGS;
  if (cmd === 'ruby') return RUBY_VALUE_FLAGS;
  if (cmd === 'bash' || cmd === 'sh' || cmd === 'zsh' || cmd === 'dash') return SHELL_VALUE_FLAGS;
  return NO_VALUE_FLAGS;
}

const TIMEOUT_ARG_FLAGS = new Set(['-k', '-s', '--kill-after', '--signal']);
const ENV_ARG_FLAGS = new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']);
const NICE_ARG_FLAGS = new Set(['-n', '--adjustment']);
const IONICE_ARG_FLAGS = new Set(['-c', '-n', '-p', '-P', '-u']);
const STDBUF_ARG_FLAGS = new Set(['-i', '-o', '-e', '--input', '--output', '--error']);

function skipFlagSequence(argv: readonly string[], start: number, argFlags: ReadonlySet<string>): number {
  let i = start;
  while (i < argv.length && argv[i].startsWith('-')) {
    const flag = argv[i];
    if (flag === '--') { i++; break; }
    i += !flag.includes('=') && argFlags.has(flag) ? 2 : 1;
  }
  return i;
}

/**
 * Turn a raw argv into a short readable job label by stripping common command
 * wrappers (timeout, env, nice, nohup, setsid, stdbuf, ionice, time) and
 * script interpreters (python3, node, bash, sh).
 */
export function formatJobLabel(argv: readonly string[]): string {
  if (argv.length === 0) return '';
  let i = 0;

  while (i < argv.length) {
    const cmd = basename(argv[i]);
    if (cmd === 'timeout') {
      i = skipFlagSequence(argv, i + 1, TIMEOUT_ARG_FLAGS);
      if (i < argv.length) i++; // duration argument
    } else if (cmd === 'env') {
      i++;
      while (i < argv.length) {
        const a = argv[i];
        if (a === '--') { i++; break; }
        if (a.startsWith('-')) {
          i += !a.includes('=') && ENV_ARG_FLAGS.has(a) ? 2 : 1;
        } else if (a.includes('=')) {
          i++;
        } else {
          break;
        }
      }
    } else if (cmd === 'nice') {
      i = skipFlagSequence(argv, i + 1, NICE_ARG_FLAGS);
    } else if (cmd === 'ionice') {
      i = skipFlagSequence(argv, i + 1, IONICE_ARG_FLAGS);
    } else if (cmd === 'stdbuf') {
      i = skipFlagSequence(argv, i + 1, STDBUF_ARG_FLAGS);
    } else if (cmd === 'nohup' || cmd === 'setsid') {
      i++;
    } else if (cmd === 'time') {
      i = skipFlagSequence(argv, i + 1, new Set(['-f', '-o']));
    } else {
      break;
    }
  }

  if (i >= argv.length) return basename(argv[0]);

  const cmd = basename(argv[i]);
  if (INTERPRETERS.test(cmd)) {
    const valueFlags = interpreterValueFlags(cmd);
    const inlineFlags = interpreterInlineFlags(cmd);
    let j = i + 1;
    while (j < argv.length && argv[j].startsWith('-')) {
      if (inlineFlags.has(argv[j])) break;
      j += !argv[j].includes('=') && valueFlags.has(argv[j]) ? 2 : 1;
    }
    if (j < argv.length && !argv[j].startsWith('-')) {
      i = j;
    }
  }

  const prog = basename(argv[i]);
  const nextArg = argv[i + 1];
  if (nextArg && !nextArg.startsWith('-')) {
    return `${prog} ${nextArg}`;
  }
  return prog;
}

/**
 * Parse a GNU `timeout` duration (in ms) from an argv, skipping common command
 * wrappers (`env`, `nice`, `ionice`, `stdbuf`, `nohup`, `setsid`, `time`).
 * Returns `null` when no `timeout` wrapper is present or when duration is 0
 * (GNU `timeout 0` disables timeout).
 */
export function parseJobTimeoutMs(argv: readonly string[]): number | null {
  if (argv.length === 0) return null;
  let i = 0;

  while (i < argv.length) {
    const cmd = basename(argv[i]);
    if (cmd === 'timeout') {
      i = skipFlagSequence(argv, i + 1, TIMEOUT_ARG_FLAGS);
      if (i >= argv.length) return null;
      const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i.exec(argv[i]);
      if (!m) return null;
      const val = Number(m[1]);
      if (!Number.isFinite(val) || val <= 0) return null;
      const unit = (m[2] ?? 's').toLowerCase();
      const mult = unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1_000;
      return Math.round(val * mult);
    } else if (cmd === 'env') {
      i++;
      while (i < argv.length) {
        const a = argv[i];
        if (a === '--') { i++; break; }
        if (a.startsWith('-')) {
          i += !a.includes('=') && ENV_ARG_FLAGS.has(a) ? 2 : 1;
        } else if (a.includes('=')) {
          i++;
        } else {
          break;
        }
      }
    } else if (cmd === 'nice') {
      i = skipFlagSequence(argv, i + 1, NICE_ARG_FLAGS);
    } else if (cmd === 'ionice') {
      i = skipFlagSequence(argv, i + 1, IONICE_ARG_FLAGS);
    } else if (cmd === 'stdbuf') {
      i = skipFlagSequence(argv, i + 1, STDBUF_ARG_FLAGS);
    } else if (cmd === 'nohup' || cmd === 'setsid') {
      i++;
    } else if (cmd === 'time') {
      i = skipFlagSequence(argv, i + 1, new Set(['-f', '-o']));
    } else {
      return null;
    }
  }
  return null;
}

const isSnapshotShell = (p: ProcEntry): boolean =>
  p.argv.some((a) => a.includes('shell-snapshots/snapshot-bash-'));

const isDeadState = (state: string): boolean => state === 'Z' || state === 'X';
/** SIGSTOP'd or traced (T/t), as Camp's freeze path leaves a job. */
const isStoppedState = (state: string): boolean => state === 'T' || state === 't';

/**
 * A child that opened a session of its own (setsid) is a detached helper daemon or MCP
 * server, not a job; the Bash tool's snapshot shell is setsid'd too but is a job wrapper.
 */
const isDetachedDaemon = (c: ProcEntry, parent: ProcEntry): boolean =>
  c.sid !== undefined && parent.sid !== undefined && c.sid !== parent.sid && !isSnapshotShell(c);

type ChildIndex = ReadonlyMap<number, readonly ProcEntry[]>;

/**
 * What a job is called and how long it may run, from its root's argv and its command's.
 * A process mid-execve reads an empty command line, or still its parent shell's, so a
 * tracked job is described again on later polls (see `redescribeJob`).
 */
function describeJob(rootArgv: readonly string[], repArgv: readonly string[]): {
  label: string;
  command: string;
  timeoutMs: number | null;
} {
  const label = formatJobLabel(repArgv);
  return {
    label,
    command: repArgv.length > 0 ? repArgv.join(' ') : label,
    timeoutMs: parseJobTimeoutMs(rootArgv) ?? parseJobTimeoutMs(repArgv)
  };
}

/**
 * Refresh a tracked job's description from its own processes (same pid and start time),
 * never from another member. An empty command line reads nothing, and a process that is
 * gone leaves what was captured from it. An orphaned job gets no other refresh.
 */
function redescribeJob(job: TrackedAgentJob, byPid: ReadonlyMap<number, ProcEntry>): void {
  const ownArgv = (pid: number, ticks: number): readonly string[] => {
    const p = byPid.get(pid);
    return p && p.starttimeTicks === ticks ? p.argv : [];
  };
  const rootArgv = ownArgv(job.rootPid, job.rootStarttimeTicks);
  const repArgv = ownArgv(job.repPid, job.repStarttimeTicks);
  const now = describeJob(rootArgv, repArgv);
  if (repArgv.length > 0) {
    job.label = now.label || job.label;
    job.command = now.command || job.command;
  }
  // Only a live root can say there is no deadline; its command's argv may still name one.
  if (rootArgv.length > 0 && (now.timeoutMs !== null || repArgv.length > 0)) job.timeoutMs = now.timeoutMs;
}

/** Follow a Claude Code snapshot-bash wrapper down to the real command it spawned. */
function unwrapSnapshotShell(p: ProcEntry, children: ChildIndex): ProcEntry {
  let cur = p;
  const visited = new Set<number>([cur.pid]);
  while (isSnapshotShell(cur)) {
    const kids = (children.get(cur.pid) ?? []).filter((c) => !visited.has(c.pid));
    if (kids.length === 0) break;
    cur = [...kids].sort((a, b) => a.starttimeTicks - b.starttimeTicks || a.pid - b.pid)[0];
    visited.add(cur.pid);
  }
  return cur;
}

/** pid -> starttimeTicks of `start` and every live descendant. */
function collectSubtree(start: ProcEntry, children: ChildIndex): Map<number, number> {
  const members = new Map<number, number>();
  const stack: ProcEntry[] = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (members.has(cur.pid)) continue;
    members.set(cur.pid, cur.starttimeTicks);
    for (const kid of children.get(cur.pid) ?? []) {
      if (!members.has(kid.pid)) stack.push(kid);
    }
  }
  return members;
}

/** Wall-clock start of a process from its /proc starttime; `nowMs` when uptime is unknown. */
function procStartedAt(p: ProcEntry, nowMs: number, uptimeSec: number | undefined, clkTck: number): number {
  if (uptimeSec === undefined) return nowMs;
  const ageSec = Math.max(0, uptimeSec - p.starttimeTicks / clkTck);
  return Math.round(nowMs - ageSec * 1000);
}

export interface DiscoveredJobTree {
  rootPid: number;
  rootStarttimeTicks: number;
  pgid: number;
  sessionPgid: number;
  repPid: number;
  repStarttimeTicks: number;
  label: string;
  command: string;
  startedAt: number;
  timeoutMs: number | null;
  /** The job's representative process is stopped (SIGSTOP, Camp's freeze). */
  stopped: boolean;
  /** Verified members (pid -> starttimeTicks) discovered in this job's subtree. */
  members: Map<number, number>;
}

/**
 * Shared process-tree discovery (card 2282 + card 2339).
 * Walks descendants of `rootPid` (the agent's PTY). Any descendant in a
 * different process group than `rootPid`, or a Claude Code snapshot-bash shell,
 * is treated as one job root; its full subtree is collected into `members`.
 * A descendant that opened its own session (setsid daemon) is skipped with its subtree.
 */
export function findAgentJobTrees(
  procs: readonly ProcEntry[],
  rootPid: number,
  opts?: { nowMs?: number; uptimeSec?: number; clkTck?: number }
): DiscoveredJobTree[] {
  const root = procs.find((p) => p.pid === rootPid);
  if (!root || isDeadState(root.state)) return [];

  const children = new Map<number, ProcEntry[]>();
  for (const p of procs) {
    if (p.pid === p.ppid || isDeadState(p.state)) continue;
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const uptimeSec = opts?.uptimeSec;
  const clkTck = opts?.clkTck ?? DEFAULT_CLK_TCK;

  const trees: DiscoveredJobTree[] = [];
  const seen = new Set<number>([root.pid]);

  const walk = (p: ProcEntry): void => {
    for (const c of children.get(p.pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (isDetachedDaemon(c, p)) continue;
      if (c.pgid !== root.pgid || isSnapshotShell(c)) {
        const rep = unwrapSnapshotShell(c, children);
        trees.push({
          rootPid: c.pid,
          rootStarttimeTicks: c.starttimeTicks,
          pgid: rep.pgid !== root.pgid ? rep.pgid : c.pgid,
          sessionPgid: root.pgid,
          repPid: rep.pid,
          repStarttimeTicks: rep.starttimeTicks,
          ...describeJob(c.argv, rep.argv),
          startedAt: procStartedAt(rep, nowMs, uptimeSec, clkTck),
          stopped: isStoppedState(rep.state),
          members: collectSubtree(c, children)
        });
      } else {
        walk(c);
      }
    }
  };

  walk(root);
  trees.sort((a, b) => a.startedAt - b.startedAt || a.repPid - b.repPid);
  return trees;
}

/**
 * Discover live background jobs started under `rootPid` (the agent's PTY).
 * A descendant in a different process group than `rootPid`, or a Claude Code
 * snapshot-bash shell, counts as one job root; its nested children are not
 * double-counted, and same-pgid processes (bwrap, CLI, MCP servers) are ignored.
 */
export function findAgentJobs(
  procs: readonly ProcEntry[],
  rootPid: number,
  opts?: { nowMs?: number; uptimeSec?: number; clkTck?: number }
): AgentJob[] {
  return findAgentJobTrees(procs, rootPid, opts).map((t) => ({
    pid: t.repPid,
    label: t.label,
    startedAt: t.startedAt,
    ...(t.stopped ? { stopped: true } : {})
  }));
}

/** Read system uptime in seconds from `/proc/uptime` (Linux only). */
export function readProcUptime(): number | null {
  if (process.platform !== 'linux') return null;
  try {
    return parseProcUptime(readFileSync('/proc/uptime', 'utf8'));
  } catch {
    return null;
  }
}

/** Snapshot all readable `/proc/<pid>` entries (Linux only; returns [] off Linux). */
export function readProcEntries(): ProcEntry[] {
  if (process.platform !== 'linux') return [];
  const out: ProcEntry[] = [];
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = parseProcStatFull(pid, readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!stat) continue;
      const argv = parseProcCmdline(readFileSync(`/proc/${pid}/cmdline`));
      out.push({ ...stat, argv });
    } catch {
      // Process exited or unreadable between readdir and readFile.
    }
  }
  return out;
}

/**
 * Env var every agent PTY carries (Hive.spawn sets it), so a process an agent started still
 * names its agent after its session's PTY is gone and it has been reparented.
 */
export const AGENT_ENV_MARKER = 'AGENT_ID';

/** The value of `key` in NUL-separated `/proc/<pid>/environ` bytes; null when absent or empty. */
export function parseEnvironValue(raw: Buffer | string, key: string): string | null {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  const prefix = `${key}=`;
  for (const entry of text.split('\0')) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length) || null;
  }
  return null;
}

/** The agent id a process inherited from its agent's PTY (Linux only; null when absent or unreadable, undefined while
 *  it cannot be told: see procEnviron). */
export function readProcAgentMarker(pid: number): string | null | undefined {
  if (process.platform !== 'linux') return null;
  const environ = readProcBytes(pid);
  if (environ === 'unsettled') return undefined;
  return environ === 'gone' ? null : parseEnvironValue(environ, AGENT_ENV_MARKER);
}

/** List live background jobs under `rootPid`, optionally reusing a shared `/proc` snapshot. */
export function listAgentJobsForRoot(
  rootPid: number,
  snapshot?: { entries: readonly ProcEntry[]; uptimeSec: number | null; nowMs?: number }
): AgentJob[] {
  if (process.platform !== 'linux' && !snapshot) return [];
  const entries = snapshot ? snapshot.entries : readProcEntries();
  const uptimeSec = snapshot ? snapshot.uptimeSec : readProcUptime();
  return findAgentJobs(entries, rootPid, {
    nowMs: snapshot?.nowMs ?? Date.now(),
    uptimeSec: uptimeSec ?? undefined
  });
}

// ---------------------------------------------------------------------------
// Background job lifecycle manager: clear control + runaway guard (card 2339)
// ---------------------------------------------------------------------------

/** Default ceiling after a session ends for orphaned jobs that set no own timeout (30 min). */
export const DEFAULT_ORPHAN_CEILING_MS = 30 * 60 * 1000;
const DEFAULT_CLEAR_GRACE_MS = 2_000;

export interface ProcSnapshot {
  entries: readonly ProcEntry[];
  uptimeSec: number | null;
  nowMs?: number;
}

export interface AgentJobKillLogEvent {
  kind: 'agent-jobs-killed';
  agentId: string;
  trigger: 'manual' | 'guard';
  source?: string;
  pids: number[];
  command: string;
  reason: string;
  killedAt: number;
}

export interface AgentJobManagerDeps {
  /** Live agentId -> PTY root pid map. */
  liveRoots: () => ReadonlyMap<string, number>;
  /** Optional current card id for an agent (used to note runaway kills on the card). */
  cardForAgent?: (agentId: string) => string | null | undefined;
  /** Optional `/proc` snapshot provider (defaults to reading Linux `/proc`). */
  snapshot?: () => ProcSnapshot;
  /** Clock provider (defaults to `Date.now`). */
  now?: () => number;
  /** Sleep provider for SIGTERM -> SIGKILL grace period. */
  sleep?: (ms: number) => Promise<void>;
  /** Signal sender (`target < 0` signals process group `-target`). */
  signal?: (target: number, sig: NodeJS.Signals) => void;
  /** Grace period between SIGTERM and SIGKILL in ms. */
  graceMs?: number;
  /** Default runaway ceiling after session end for jobs without their own `timeout`. */
  defaultCeilingMs?: number;
  /** Camp's own PID (never signalled). Defaults to `process.pid`. */
  selfPid?: number;
  /** Log sink (e.g. `hive.appendLog`). */
  appendLog?: (ev: AgentJobKillLogEvent) => void;
  /** Appends a note to a card when the runaway guard kills a job. */
  noteCard?: (cardId: string, note: string) => void;
  /** Notifies desktop/phone listeners when the runaway guard kills a job. */
  onKillNotice?: (notice: AgentJobKillNotice) => void;
  /** The agent id a process carries in its environment (defaults to reading `/proc/<pid>/environ`); undefined: ask again. */
  agentOf?: (pid: number) => string | null | undefined;
}

interface TrackedAgentJob {
  key: string;
  rootPid: number;
  rootStarttimeTicks: number;
  pgid: number;
  sessionPgid: number;
  repPid: number;
  repStarttimeTicks: number;
  label: string;
  command: string;
  startedAt: number;
  timeoutMs: number | null;
  cardId: string | null;
  knownMembers: Map<number, number>;
  state: 'running' | 'orphaned';
  sessionEndedAt: number | null;
}

export interface AgentJobManager {
  sync(snapOverride?: ProcSnapshot): Record<string, AgentJob[]>;
  markSessionStarted(agentId: string): void;
  markSessionEnded(agentId: string, atMs?: number): void;
  clearJobs(agentId: string, opts?: { source?: string; reason?: string }): Promise<AgentJobClearResult>;
  sweepRunaways(atMs?: number): Promise<AgentJobClearResult[]>;
  /** Track every untracked process that carries an agent's id (jobs that outlived a Camp restart). */
  adoptOrphans(): void;
  getNotice(agentId: string): AgentJobKillNotice | null;
  /** Every agent's current runaway notice; a notice dropped here (new session, clear) leaves the tiles too. */
  listNotices(): Record<string, AgentJobKillNotice>;
}

function defaultSignal(target: number, sig: NodeJS.Signals): void {
  try {
    process.kill(target, sig);
  } catch {
    // Process/group already exited or unpermitted.
  }
}

function defaultSnapshot(nowMs: number): ProcSnapshot {
  if (process.platform !== 'linux') return { entries: [], uptimeSec: null, nowMs };
  return { entries: readProcEntries(), uptimeSec: readProcUptime(), nowMs };
}

/**
 * Tracks live and orphaned background jobs per agent so:
 *  - plain stop leaves background jobs running (B) and keeps them visible on tiles,
 *  - manual clear kills every job process/group for that agent (and never CLI/Camp/other agents),
 *  - runaway guard kills orphaned jobs past their own timeout or Camp's default ceiling,
 *    logging every kill and noting both the tile and card.
 */
export function createAgentJobManager(deps: AgentJobManagerDeps): AgentJobManager {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sendSignal = deps.signal ?? defaultSignal;
  const graceMs = deps.graceMs ?? DEFAULT_CLEAR_GRACE_MS;
  const defaultCeilingMs = deps.defaultCeilingMs ?? DEFAULT_ORPHAN_CEILING_MS;
  const selfPid = deps.selfPid ?? process.pid;
  const takeSnapshot = (): ProcSnapshot => (deps.snapshot ? deps.snapshot() : defaultSnapshot(now()));

  // agentId -> (key "${rootPid}:${rootStarttimeTicks}" -> TrackedAgentJob)
  const tracked = new Map<string, Map<string, TrackedAgentJob>>();
  const notices = new Map<string, AgentJobKillNotice>();
  const clearing = new Map<string, Promise<AgentJobClearResult>>();
  // agentId -> its latest session's PTY root and process group; that group (CLI, MCP servers) is never a job.
  const sessionRoots = new Map<string, { rootPid: number; pgid: number }>();
  const readAgentMarker = deps.agentOf ?? readProcAgentMarker;

  /** An agent is live while its PTY root process exists; a listed PTY whose process died is not. */
  function agentIsLive(agentId: string, liveRoots: ReadonlyMap<string, number>, byPid: ReadonlyMap<number, ProcEntry>): boolean {
    const rootPid = liveRoots.get(agentId);
    return rootPid !== undefined && byPid.has(rootPid);
  }

  function indexProcs(entries: readonly ProcEntry[]): {
    byPid: Map<number, ProcEntry>;
    children: Map<number, ProcEntry[]>;
  } {
    const byPid = new Map<number, ProcEntry>();
    const children = new Map<number, ProcEntry[]>();
    for (const p of entries) {
      if (isDeadState(p.state)) continue;
      byPid.set(p.pid, p);
      if (p.pid === p.ppid) continue;
      const list = children.get(p.ppid);
      if (list) list.push(p);
      else children.set(p.ppid, [p]);
    }
    return { byPid, children };
  }

  function forbiddenSet(
    byPid: ReadonlyMap<number, ProcEntry>,
    liveRoots: ReadonlyMap<string, number>,
    extraSessionPgids: ReadonlySet<number>
  ): { pids: Set<number>; pgids: Set<number> } {
    const pids = new Set<number>([selfPid]);
    const pgids = new Set<number>();
    const selfProc = byPid.get(selfPid);
    if (selfProc) pgids.add(selfProc.pgid);
    for (const rootPid of liveRoots.values()) {
      pids.add(rootPid);
      const r = byPid.get(rootPid);
      if (r) pgids.add(r.pgid);
    }
    for (const sp of extraSessionPgids) {
      if (sp > 0) pgids.add(sp);
    }
    return { pids, pgids };
  }

  /**
   * Verify which members of `job` are still alive in `entries`, checking
   * `starttimeTicks` to prevent killing PID-recycled strangers. Also discovers
   * new descendants of verified live members (and same-pgid members when the
   * job owns a distinct pgid).
   */
  function liveMembersOf(
    job: TrackedAgentJob,
    byPid: ReadonlyMap<number, ProcEntry>,
    children: ReadonlyMap<number, ProcEntry[]>,
    forbidden: { pids: ReadonlySet<number>; pgids: ReadonlySet<number> }
  ): ProcEntry[] {
    const verified = new Map<number, ProcEntry>();
    for (const [pid, ticks] of job.knownMembers) {
      if (forbidden.pids.has(pid)) continue;
      const p = byPid.get(pid);
      if (p && p.starttimeTicks === ticks) {
        verified.set(pid, p);
      }
    }
    if (verified.size === 0) return [];

    // Walk descendants of verified members.
    const stack = [...verified.values()];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const kid of children.get(cur.pid) ?? []) {
        if (verified.has(kid.pid) || forbidden.pids.has(kid.pid)) continue;
        verified.set(kid.pid, kid);
        job.knownMembers.set(kid.pid, kid.starttimeTicks);
        stack.push(kid);
      }
    }

    // If the job runs in its own non-session process group and at least one
    // verified member is in that group, include any other live members of that
    // group (e.g. reparented children that stayed in the job's pgid).
    if (job.pgid > 0 && job.pgid !== job.sessionPgid && !forbidden.pgids.has(job.pgid)) {
      let hasVerifiedInGroup = false;
      for (const p of verified.values()) {
        if (p.pgid === job.pgid) { hasVerifiedInGroup = true; break; }
      }
      if (hasVerifiedInGroup) {
        for (const p of byPid.values()) {
          if (p.pgid === job.pgid && !verified.has(p.pid) && !forbidden.pids.has(p.pid)) {
            verified.set(p.pid, p);
            job.knownMembers.set(p.pid, p.starttimeTicks);
          }
        }
      }
    }

    redescribeJob(job, byPid);
    return [...verified.values()];
  }

  function sync(snapOverride?: ProcSnapshot): Record<string, AgentJob[]> {
    const snap = snapOverride ?? takeSnapshot();
    const nowMs = snap.nowMs ?? now();
    const liveRoots = deps.liveRoots();
    const { byPid, children } = indexProcs(snap.entries);

    // 1. Discover live jobs under active PTY roots.
    for (const [agentId, rootPid] of liveRoots) {
      const root = byPid.get(rootPid);
      if (root) sessionRoots.set(agentId, { rootPid, pgid: root.pgid });
      const trees = findAgentJobTrees(snap.entries, rootPid, {
        nowMs,
        uptimeSec: snap.uptimeSec ?? undefined
      });
      if (trees.length === 0) continue;
      let agentMap = tracked.get(agentId);
      if (!agentMap) {
        agentMap = new Map();
        tracked.set(agentId, agentMap);
      }
      for (const t of trees) {
        const key = `${t.rootPid}:${t.rootStarttimeTicks}`;
        const existing = agentMap.get(key);
        if (existing) {
          for (const [pid, ticks] of t.members) existing.knownMembers.set(pid, ticks);
          existing.label = t.label || existing.label;
          existing.command = t.command || existing.command;
          if (t.timeoutMs !== null) existing.timeoutMs = t.timeoutMs;
          if (!existing.cardId) existing.cardId = deps.cardForAgent?.(agentId) ?? null;
          existing.pgid = t.pgid;
          // A snapshot shell's command appears after the shell itself was first seen.
          existing.repPid = t.repPid;
          existing.repStarttimeTicks = t.repStarttimeTicks;
          existing.sessionPgid = t.sessionPgid;
          existing.state = 'running';
          existing.sessionEndedAt = null;
        } else {
          agentMap.set(key, {
            key,
            rootPid: t.rootPid,
            rootStarttimeTicks: t.rootStarttimeTicks,
            pgid: t.pgid,
            sessionPgid: t.sessionPgid,
            repPid: t.repPid,
            repStarttimeTicks: t.repStarttimeTicks,
            label: t.label,
            command: t.command,
            startedAt: t.startedAt,
            timeoutMs: t.timeoutMs,
            cardId: deps.cardForAgent?.(agentId) ?? null,
            knownMembers: new Map(t.members),
            state: 'running',
            sessionEndedAt: null
          });
        }
      }
    }

    // 2. Reconcile all tracked jobs (including stopped/dormant agents).
    const out: Record<string, AgentJob[]> = {};
    for (const [agentId, agentMap] of tracked) {
      const sessionPgids = new Set<number>();
      for (const j of agentMap.values()) sessionPgids.add(j.sessionPgid);
      const forbidden = forbiddenSet(byPid, liveRoots, sessionPgids);
      const isLiveAgent = agentIsLive(agentId, liveRoots, byPid);
      const visible: AgentJob[] = [];

      for (const [key, job] of agentMap) {
        const live = liveMembersOf(job, byPid, children, forbidden);
        if (live.length === 0) {
          agentMap.delete(key);
          continue;
        }
        if (isLiveAgent) {
          // A live agent's job is off the orphan clock, including one a restart reparented
          // away from the new PTY; the clock starts again when this session ends.
          job.state = 'running';
          job.sessionEndedAt = null;
        } else if (job.state === 'running') {
          job.state = 'orphaned';
          job.sessionEndedAt = nowMs;
        }
        // Prefer the original repPid if still alive, else the oldest live member.
        const repAlive = live.find((p) => p.pid === job.repPid && p.starttimeTicks === job.repStarttimeTicks);
        const rep = repAlive ?? live.sort((a, b) => a.starttimeTicks - b.starttimeTicks || a.pid - b.pid)[0];
        visible.push({
          pid: rep.pid,
          label: job.label,
          startedAt: job.startedAt,
          ...(isStoppedState(rep.state) ? { stopped: true } : {})
        });
      }

      if (agentMap.size === 0) {
        tracked.delete(agentId);
      } else if (visible.length > 0) {
        visible.sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid);
        out[agentId] = visible;
      }
    }

    return out;
  }

  /**
   * Track live processes that carry an agent's id but no tracked job holds: jobs started
   * after the last poll of a session whose PTY had already exited, and jobs that outlived a
   * Camp restart. Camp's own process tree (live PTYs, helpers) and an agent's last session
   * process group (its CLI and MCP servers) are never adopted.
   */
  function adoptUntracked(snap: ProcSnapshot, onlyAgent: string | null, atMs: number): void {
    const nowMs = snap.nowMs ?? now();
    const liveRoots = deps.liveRoots();
    const { byPid, children } = indexProcs(snap.entries);
    const forbidden = forbiddenSet(byPid, liveRoots, new Set());
    const self = byPid.get(selfPid);
    const campTree = self ? collectSubtree(self, children) : new Map<number, number>([[selfPid, -1]]);
    const owned = new Map<number, number>();
    for (const agentMap of tracked.values()) {
      for (const job of agentMap.values()) {
        for (const [pid, ticks] of job.knownMembers) owned.set(pid, ticks);
      }
    }

    const candidates = new Map<number, string>();
    const unowned = [...byPid.values()].filter((p) => !campTree.has(p.pid) && owned.get(p.pid) !== p.starttimeTicks
      && !forbidden.pids.has(p.pid) && !forbidden.pgids.has(p.pgid));
    // One still unread at the pass limit is left out of this scan only; the next one asks again.
    settle(unowned, (p) => {
      const agentId = readAgentMarker(p.pid);
      if (agentId === undefined) return false;
      if (!agentId || (onlyAgent !== null && agentId !== onlyAgent)) return true;
      const session = sessionRoots.get(agentId);
      if (!session || (p.pid !== session.rootPid && p.pgid !== session.pgid)) candidates.set(p.pid, agentId);
      return true;
    });

    for (const [pid, agentId] of candidates) {
      const p = byPid.get(pid)!;
      if (candidates.get(p.ppid) === agentId) continue; // inside a tree adopted from its parent
      const members = new Map<number, number>();
      for (const [mpid, ticks] of collectSubtree(p, children)) {
        if (!campTree.has(mpid) && !forbidden.pids.has(mpid)) members.set(mpid, ticks);
      }
      const rep = unwrapSnapshotShell(p, children);
      const live = agentIsLive(agentId, liveRoots, byPid);
      // Signal the group only when its leader is this agent's own process.
      const ownGroup = p.pgid > 0 && candidates.get(p.pgid) === agentId;
      let agentMap = tracked.get(agentId);
      if (!agentMap) {
        agentMap = new Map();
        tracked.set(agentId, agentMap);
      }
      const key = `${p.pid}:${p.starttimeTicks}`;
      agentMap.set(key, {
        key,
        rootPid: p.pid,
        rootStarttimeTicks: p.starttimeTicks,
        pgid: ownGroup ? p.pgid : 0,
        sessionPgid: sessionRoots.get(agentId)?.pgid ?? 0,
        repPid: rep.pid,
        repStarttimeTicks: rep.starttimeTicks,
        ...describeJob(p.argv, rep.argv),
        startedAt: procStartedAt(rep, nowMs, snap.uptimeSec ?? undefined, DEFAULT_CLK_TCK),
        cardId: deps.cardForAgent?.(agentId) ?? null,
        knownMembers: members,
        state: live ? 'running' : 'orphaned',
        sessionEndedAt: live ? null : atMs
      });
    }
  }

  function markSessionStarted(agentId: string): void {
    notices.delete(agentId);
    // node-pty makes the PTY root a session and group leader, so its pid is the group id
    // until a sync reads the real one.
    const rootPid = deps.liveRoots().get(agentId);
    if (rootPid !== undefined) sessionRoots.set(agentId, { rootPid, pgid: rootPid });
  }

  function markSessionEnded(agentId: string, atMs?: number): void {
    const endTime = atMs ?? now();
    const snap = takeSnapshot();
    sync(snap);
    adoptUntracked(snap, agentId, endTime);
    const agentMap = tracked.get(agentId);
    if (!agentMap) return;
    for (const job of agentMap.values()) {
      if (job.state === 'running') {
        job.state = 'orphaned';
        job.sessionEndedAt = endTime;
      }
    }
  }

  function adoptOrphans(): void {
    const snap = takeSnapshot();
    sync(snap);
    adoptUntracked(snap, null, snap.nowMs ?? now());
  }

  async function killTrackedJobs(
    agentId: string,
    jobsToKill: readonly TrackedAgentJob[],
    meta: { trigger: 'manual' | 'guard'; source?: string; reason: string }
  ): Promise<AgentJobClearResult> {
    const agentMap = tracked.get(agentId);
    if (!agentMap || jobsToKill.length === 0) {
      return { ok: true, agentId, killed: false, pids: [], command: '', reason: meta.reason };
    }

    const snap1 = takeSnapshot();
    const liveRoots1 = deps.liveRoots();
    const { byPid: byPid1, children: children1 } = indexProcs(snap1.entries);
    const sessionPgids = new Set<number>(jobsToKill.map((j) => j.sessionPgid));
    const forbidden1 = forbiddenSet(byPid1, liveRoots1, sessionPgids);

    // Also never signal any live job belonging to a DIFFERENT agent.
    for (const [otherId, otherMap] of tracked) {
      if (otherId === agentId) continue;
      for (const otherJob of otherMap.values()) {
        for (const pid of otherJob.knownMembers.keys()) forbidden1.pids.add(pid);
        if (otherJob.pgid > 0) forbidden1.pgids.add(otherJob.pgid);
      }
    }

    const allPids = new Set<number>();
    const safePgids = new Set<number>();
    const soloPids = new Set<number>();
    const commands: string[] = [];

    for (const job of jobsToKill) {
      const live = liveMembersOf(job, byPid1, children1, forbidden1);
      if (live.length === 0) {
        agentMap.delete(job.key);
        continue;
      }
      if (job.command && !commands.includes(job.command)) commands.push(job.command);
      const canSignalGroup = job.pgid > 0 && job.pgid !== job.sessionPgid && !forbidden1.pgids.has(job.pgid)
        && live.some((p) => p.pgid === job.pgid);
      if (canSignalGroup) safePgids.add(job.pgid);
      for (const p of live) {
        if (forbidden1.pids.has(p.pid)) continue;
        allPids.add(p.pid);
        if (!canSignalGroup || p.pgid !== job.pgid) {
          soloPids.add(p.pid);
        }
      }
    }

    if (allPids.size === 0) {
      if (agentMap.size === 0) tracked.delete(agentId);
      return { ok: true, agentId, killed: false, pids: [], command: '', reason: meta.reason };
    }

    // 1. Polite SIGTERM
    for (const pgid of safePgids) sendSignal(-pgid, 'SIGTERM');
    for (const pid of soloPids) sendSignal(pid, 'SIGTERM');

    await sleep(graceMs);

    // 2. Re-verify survivors via starttimeTicks and escalate with SIGKILL
    const snap2 = takeSnapshot();
    const liveRoots2 = deps.liveRoots();
    const { byPid: byPid2, children: children2 } = indexProcs(snap2.entries);
    const forbidden2 = forbiddenSet(byPid2, liveRoots2, sessionPgids);
    for (const [otherId, otherMap] of tracked) {
      if (otherId === agentId) continue;
      for (const otherJob of otherMap.values()) {
        for (const pid of otherJob.knownMembers.keys()) forbidden2.pids.add(pid);
        if (otherJob.pgid > 0) forbidden2.pgids.add(otherJob.pgid);
      }
    }

    const killPgids = new Set<number>();
    const killSoloPids = new Set<number>();
    for (const job of jobsToKill) {
      const survivors = liveMembersOf(job, byPid2, children2, forbidden2);
      if (survivors.length === 0) continue;
      const canSignalGroup = job.pgid > 0 && job.pgid !== job.sessionPgid && !forbidden2.pgids.has(job.pgid)
        && survivors.some((p) => p.pgid === job.pgid);
      if (canSignalGroup) killPgids.add(job.pgid);
      for (const p of survivors) {
        if (forbidden2.pids.has(p.pid)) continue;
        allPids.add(p.pid);
        if (!canSignalGroup || p.pgid !== job.pgid) {
          killSoloPids.add(p.pid);
        }
      }
    }

    for (const pgid of killPgids) sendSignal(-pgid, 'SIGKILL');
    for (const pid of killSoloPids) sendSignal(pid, 'SIGKILL');

    for (const job of jobsToKill) agentMap.delete(job.key);
    if (agentMap.size === 0) tracked.delete(agentId);

    const pids = [...allPids].sort((a, b) => a - b);
    const command = commands.join('; ');
    const killedAt = now();

    deps.appendLog?.({
      kind: 'agent-jobs-killed',
      agentId,
      trigger: meta.trigger,
      ...(meta.source ? { source: meta.source } : {}),
      pids,
      command,
      reason: meta.reason,
      killedAt
    });

    return { ok: true, agentId, killed: true, pids, command, reason: meta.reason };
  }

  async function clearJobs(
    agentId: string,
    opts?: { source?: string; reason?: string }
  ): Promise<AgentJobClearResult> {
    const inFlight = clearing.get(agentId);
    if (inFlight) return inFlight;

    const reason = opts?.reason ?? (opts?.source ? `manual-clear (${opts.source})` : 'manual-clear');
    const promise = (async (): Promise<AgentJobClearResult> => {
      notices.delete(agentId);
      const snap = takeSnapshot();
      sync(snap);
      adoptUntracked(snap, agentId, snap.nowMs ?? now());
      const agentMap = tracked.get(agentId);
      if (!agentMap || agentMap.size === 0) {
        return { ok: true, agentId, killed: false, pids: [], command: '', reason };
      }
      return killTrackedJobs(agentId, [...agentMap.values()], {
        trigger: 'manual',
        source: opts?.source,
        reason
      });
    })().finally(() => {
      clearing.delete(agentId);
    });

    clearing.set(agentId, promise);
    return promise;
  }

  async function sweepRunaways(atMs?: number): Promise<AgentJobClearResult[]> {
    const nowMs = atMs ?? now();
    sync();

    const overdueByAgent = new Map<string, TrackedAgentJob[]>();
    for (const [agentId, agentMap] of tracked) {
      if (clearing.has(agentId)) continue;
      for (const job of agentMap.values()) {
        if (job.state !== 'orphaned' || job.sessionEndedAt === null) continue;
        const deadline = job.timeoutMs !== null
          ? job.startedAt + job.timeoutMs
          : job.sessionEndedAt + defaultCeilingMs;
        if (nowMs >= deadline) {
          const list = overdueByAgent.get(agentId);
          if (list) list.push(job);
          else overdueByAgent.set(agentId, [job]);
        }
      }
    }

    const results: AgentJobClearResult[] = [];
    for (const [agentId, overdue] of overdueByAgent) {
      if (clearing.has(agentId)) continue;
      const hasOwnTimeout = overdue.some((j) => j.timeoutMs !== null);
      const reason = hasOwnTimeout
        ? `runaway-guard: orphan exceeded own timeout`
        : `runaway-guard: orphan exceeded default ceiling (${Math.round(defaultCeilingMs / 1000)}s)`;

      const res = await killTrackedJobs(agentId, overdue, { trigger: 'guard', reason });
      if (!res.killed) continue;

      const notice: AgentJobKillNotice = {
        agentId,
        pids: res.pids,
        command: res.command,
        reason: res.reason,
        killedAt: nowMs
      };
      notices.set(agentId, notice);
      try { deps.onKillNotice?.(notice); } catch { /* best-effort */ }

      const cardIds = new Set<string>();
      for (const j of overdue) {
        if (j.cardId) cardIds.add(j.cardId);
      }
      if (cardIds.size === 0) {
        const fallbackCard = deps.cardForAgent?.(agentId);
        if (fallbackCard) cardIds.add(fallbackCard);
      }
      for (const cardId of cardIds) {
        try {
          deps.noteCard?.(
            cardId,
            `Runaway guard killed background job (${res.command || `pids ${res.pids.join(', ')}`}, pids ${res.pids.join(', ')}) — ${res.reason}`
          );
        } catch {
          // A missing or unwritable card must never abort the guard kill or log.
        }
      }

      results.push(res);
    }

    return results;
  }

  function getNotice(agentId: string): AgentJobKillNotice | null {
    return notices.get(agentId) ?? null;
  }

  function listNotices(): Record<string, AgentJobKillNotice> {
    return Object.fromEntries(notices);
  }

  return {
    sync,
    markSessionStarted,
    markSessionEnded,
    clearJobs,
    sweepRunaways,
    adoptOrphans,
    getNotice,
    listNotices
  };
}
