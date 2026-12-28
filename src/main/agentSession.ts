import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTreeSync } from './removeTree';
import { AGENT_PRIORITY, AGENT_SLICE, agentScopeAvailable, agentScopePrefix, backgroundPriorityTools, inAgentScope, wrapForBackgroundPriority } from './agentScope';
import { campTempDir } from './campTempDir';
import { readProcBytes, settle } from './procEnviron';

/**
 * At most one live session per agent, however the last Camp ended (12-23: a SIGBUS left five old sessions working
 * beside the new ones). Every agent session starts through AgentSessions.prepare(), which
 *  1. ends what an earlier owner of this hive left, once, before the first spawn;
 *  2. sets the identity the next owner's sweep reads: AGENT_ID and HIVE_ROOT, or CAMP_HIDDEN_HIVE for a session of no agent;
 *  3. binds the session's scope to a lifeline scope that ends with this process, so systemd ends the session with it.
 * The owner is the process that holds the PTYs: the hive host, or main when the hive runs there.
 */

/** unread: its environment or command line could not be told within the pass limit, so what they say here is not all. */
export interface ProcRow { pid: number; ppid: number; start: number; startedAt: number; args: string; env: Record<string, string>; cgroup: string; unread?: boolean }
export interface ProcId { pid: number; start: number }
export interface Lifeline { alive(): boolean }
export type PreparedSession = { ok: true; file: string; args: string[]; env: Record<string, string>; unit?: string } | { ok: false; error: string };
export interface SessionRequest { agentId: string | null; file: string; args: string[]; env: Record<string, string> }

export interface AgentSessionsDeps {
  hiveRoot: string;
  ledgerFile: string;
  log: (row: Record<string, unknown>) => void;
  /** The process whose end ends the sessions; default this one. */
  owner?: ProcId & { startedAt: number };
  /** Electron main: its children are Camp's own when the owner is the hive host below it. */
  campPid?: number;
  /** null = no systemd here; default the real one when a user scope can be made. */
  systemd?: { startLifeline(unit: string): Lifeline | null } | null;
  /** This user's processes, zombies left out; only the given pids when named. identity false: args and env are not read. */
  procs?: (pids?: readonly number[], identity?: boolean) => ProcRow[];
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  graceMs?: number;
  now?: () => number;
}

/** What the spawn sites call. */
export type SessionGate = Pick<AgentSessions, 'prepare' | 'started' | 'ended'>;

const HIDDEN_ENV = 'CAMP_HIDDEN_HIVE';
const IDENTITY_ENV = ['AGENT_ID', 'HIVE_ROOT', HIDDEN_ENV];
/** Without these systemd-run cannot find the user manager; an SDK wake's minimal env has neither. */
const BUS_ENV = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
/** A session that ignores TERM is KILLed this long after its lifeline ends. */
const STOP_TIMEOUT_SEC = 3;
const DEFAULT_GRACE_MS = 3_000;
const GRACE_STEP_MS = 50;
const LIFELINE_START_TIMEOUT_MS = 5_000;
/** Times the sweep looks again for processes a leftover started while it was being ended. */
const KILL_ROUNDS = 3;
/** The kernel's USER_HZ, the unit of a process start time in /proc. */
const TICKS_PER_SEC = 100;

const LINUX = process.platform === 'linux';
const key = (p: ProcId): string => `${p.pid}:${p.start}`;
const safeUnit = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '-');

interface LedgerEntry extends ProcId { agent: string; startedAt: number; unit?: string; owner: ProcId }
interface Leftover extends ProcId { agent: string | null; startedAt: number; members: ProcId[]; signal: NodeJS.Signals | null }

export class AgentSessions {
  private lifeline: Lifeline | null = null;
  private swept = false;
  private survivors: Leftover[] = [];
  /** Processes the last sweep could not read, so any may be an earlier session. */
  private unread: ProcId[] = [];
  /** Processes that already have their unread row. */
  private readonly loggedUnread = new Set<string>();
  private seq = 0;
  private readonly mine = new Map<number, number>();
  private self: (ProcId & { startedAt: number }) | null = null;

  constructor(public deps: AgentSessionsDeps) {}

  /** Everything one session start needs; ok:false when a leftover of the same agent will not end. */
  prepare(req: SessionRequest): PreparedSession {
    const stuck = this.clearLeftovers(req.agentId);
    if (stuck.length) {
      return { ok: false, error: `an earlier session of ${req.agentId} is still running and does not end: pid ${stuck.map((p) => p.pid).join(', ')}` };
    }
    if (req.agentId !== null && this.unread.length) {
      return { ok: false, error: `a process that may be an earlier session of ${req.agentId} cannot be read yet: pid ${this.unread.map((p) => p.pid).join(', ')}` };
    }
    const env = { ...req.env };
    if (req.agentId === null) {
      delete env.AGENT_ID;
      env[HIDDEN_ENV] = this.deps.hiveRoot;
    } else {
      delete env[HIDDEN_ENV];
      env.AGENT_ID = req.agentId;
      env.HIVE_ROOT = this.deps.hiveRoot;
    }
    const inner = wrapForBackgroundPriority(req.file, req.args, backgroundPriorityTools(), AGENT_PRIORITY);
    const systemd = this.systemd();
    if (!systemd) return { ok: true, ...inner, env };

    // systemd-run needs the bus address; a caller that kept it out of the session's env still gets that env.
    const lent = BUS_ENV.filter((k) => env[k] === undefined && process.env[k] !== undefined);
    for (const k of lent) env[k] = process.env[k] as string;
    const command = [...(lent.length ? ['env', ...lent.flatMap((k) => ['-u', k])] : []), inner.file, ...inner.args];
    const life = this.ensureLifeline(systemd);
    if (!life) return { ok: true, file: 'systemd-run', args: [...agentScopePrefix(), ...command], env };
    const unit = `camp-agent-${safeUnit(req.agentId ?? 'hidden')}-${this.stamp()}`;
    const bind = [`--unit=${unit}`, `--property=BindsTo=${life}.scope`, `--property=After=${life}.scope`, `--property=TimeoutStopSec=${STOP_TIMEOUT_SEC}`];
    return { ok: true, file: 'systemd-run', args: [...agentScopePrefix().flatMap((a) => (a === '--' ? [...bind, a] : [a])), ...command], env, unit };
  }

  /** Puts a running session on the ledger, so the next owner can say what a crash ended. */
  started(s: { agentId: string; pid: number; unit?: string }): void {
    const row = this.procs([s.pid], false).find((p) => p.pid === s.pid);
    if (!row) return;
    const { pid, start } = this.owner();
    this.mine.set(s.pid, row.start);
    const entry: LedgerEntry = { agent: s.agentId, pid: s.pid, start: row.start, startedAt: row.startedAt, ...(s.unit ? { unit: s.unit } : {}), owner: { pid, start } };
    this.writeLedger([...this.readLedger().filter((e) => key(e) !== key(entry)), entry]);
  }

  ended(pid: number): void {
    const start = this.mine.get(pid);
    if (start === undefined) return;
    this.mine.delete(pid);
    this.forget([{ pid, start }]);
  }

  /** Ends what earlier owners left; the first call that can read every process does the work, a later one looks again
   *  and adds to what is known. Blocks until the new leftovers are gone or will not go. */
  sweep(): void {
    if (this.swept) return;
    const ledger = this.readLedger();
    const all = this.procs();
    // A known survivor is not looked for again: once its root has died, nothing may say whose a child of it is.
    const known = new Set(this.survivors.flatMap((s) => s.members.map(key)));
    const found = this.leftovers(all.filter((p) => !known.has(key(p))), ledger);
    const unread = this.unreadSessions(all, [...this.survivors, ...found]); // before end(), which leaves only the survivors as members
    this.end(found);
    const left = found.filter((s) => s.members.length > 0);
    for (const s of found) this.logEnded(s, left.includes(s) ? 'still-alive' : 'swept');
    const running = new Set(all.map(key));
    const covered = new Set([...this.survivors, ...found].map(key));
    for (const e of ledger) {
      if (!running.has(key(e)) && !covered.has(key(e))) this.logEnded({ ...e, members: [], signal: null }, 'died-with-camp');
    }
    // Still on the ledger: sessions that would not end, and any this process itself started before.
    const gone = new Set(found.filter((s) => !left.includes(s)).map(key));
    const kept = ledger.filter((e) => running.has(key(e)) && !gone.has(key(e)));
    if (kept.length !== ledger.length) this.writeLedger(kept);
    for (const p of unread) {
      if (this.loggedUnread.has(key(p))) continue;
      this.loggedUnread.add(key(p));
      this.logEnded({ agent: null, pid: p.pid, start: p.start, startedAt: p.startedAt, members: [], signal: null }, 'unread');
    }
    this.survivors = [...this.survivors, ...left];
    this.unread = unread.map(({ pid, start }) => ({ pid, start }));
    this.swept = unread.length === 0;
  }

  /** Processes from before the owner that could not be read and are not already a leftover's. */
  private unreadSessions(all: ProcRow[], found: Leftover[]): ProcRow[] {
    const owner = this.owner();
    const own = this.ownTree(all, owner);
    const taken = new Set(found.flatMap((s) => s.members.map(key)));
    return all.filter((p) => p.unread && startedBy(p, owner) && !own.has(p.pid) && !notASession(p) && !taken.has(key(p)));
  }

  /** Sweeps until it could read everything, then tries this agent's survivors again. Returns the processes that still will not end. */
  private clearLeftovers(agentId: string | null): ProcId[] {
    const earlier = new Set(this.survivors);
    this.sweep();
    const its = this.survivors.filter((s) => s.agent === agentId);
    if (!its.length) return [];
    const again = its.filter((s) => earlier.has(s)); // this call's sweep has just tried the others
    if (again.length) {
      this.kill(again);
      for (const s of again.filter((x) => x.members.length === 0)) {
        this.logEnded(s, 'swept');
        this.forget([s]);
        this.survivors = this.survivors.filter((x) => x !== s);
      }
    }
    // A hidden check has no agent that could end up twice, so its leftover blocks nobody.
    return agentId === null ? [] : its.flatMap((s) => s.members);
  }

  private leftovers(all: ProcRow[], ledger: LedgerEntry[]): Leftover[] {
    const owner = this.owner();
    const own = this.ownTree(all, owner);
    const spared = (p: ProcRow): boolean => own.has(p.pid) || notASession(p);
    const recorded = new Map(ledger.map((e) => [key(e), e]));
    const agentOf = (p: ProcRow): string | null | undefined => {
      if (p.env.AGENT_ID && p.env.HIVE_ROOT === this.deps.hiveRoot) return p.env.AGENT_ID;
      if (p.env[HIDDEN_ENV] === this.deps.hiveRoot) return null;
      return recorded.get(key(p))?.agent;
    };
    const matched = new Map<number, ProcRow>();
    for (const p of all) if (startedBy(p, owner) && !spared(p) && agentOf(p) !== undefined) matched.set(p.pid, p);

    const children = childrenOf(all);
    const ownScopes = new Set(all.filter((p) => own.has(p.pid)).map((p) => p.cgroup));
    const taken = new Set<number>();
    const out: Leftover[] = [];
    // Oldest first: a session is older than everything it started, so its row carries the session's own pid.
    for (const root of [...matched.values()].sort((a, b) => a.start - b.start || a.pid - b.pid)) {
      if (taken.has(root.pid)) continue;
      const members: ProcRow[] = [];
      const add = (p: ProcRow): void => {
        if (taken.has(p.pid) || spared(p)) return;
        taken.add(p.pid);
        members.push(p);
        for (const c of children.get(p.pid) ?? []) add(c);
      };
      add(root);
      // A scope of agents.slice holds one session, so all of it goes, also a child that dropped its env and its parent.
      if (isSessionScope(root.cgroup) && !ownScopes.has(root.cgroup)) for (const p of all) if (p.cgroup === root.cgroup) add(p);
      out.push({ agent: agentOf(root) ?? null, pid: root.pid, start: root.start, startedAt: root.startedAt, members: members.map(({ pid, start }) => ({ pid, start })), signal: null });
    }
    return out;
  }

  /** Camp itself: the owner, what started it, and what it or Electron main started. */
  private ownTree(all: ProcRow[], owner: ProcId): Set<number> {
    const byPid = new Map(all.map((p) => [p.pid, p]));
    const children = childrenOf(all);
    const own = new Set<number>();
    const down = (pid: number): void => {
      if (own.has(pid)) return;
      own.add(pid);
      for (const c of children.get(pid) ?? []) down(c.pid);
    };
    down(owner.pid);
    if (this.deps.campPid !== undefined) down(this.deps.campPid);
    for (let p = byPid.get(owner.pid); p && p.ppid > 1; p = byPid.get(p.ppid)) own.add(p.ppid);
    return own;
  }

  /** TERM, a grace, KILL. What still runs afterwards stays in each leftover's members. */
  private end(found: Leftover[]): void {
    if (!found.length) return;
    this.signal(found, 'SIGTERM');
    this.awaitGone(found);
    this.kill(found);
  }

  private kill(found: Leftover[]): void {
    for (let round = 0; round < KILL_ROUNDS; round++) {
      this.refresh(found, this.procs(), true);
      const before = new Set(found.flatMap((s) => s.members.map(key)));
      if (!before.size) return;
      this.signal(found, 'SIGKILL');
      this.awaitGone(found);
      this.refresh(found, this.procs(), true);
      if (found.every((s) => s.members.every((m) => before.has(key(m))))) return;
    }
  }

  private signal(found: Leftover[], signal: NodeJS.Signals): void {
    this.refresh(found); // right before the signal: a pid that now names a newer process gets none
    for (const s of found) {
      for (const m of s.members) {
        s.signal = signal;
        try { (this.deps.kill ?? process.kill)(m.pid, signal); } catch { /* it ended first */ }
      }
    }
  }

  private awaitGone(found: Leftover[]): void {
    this.refresh(found);
    const grace = this.deps.graceMs ?? DEFAULT_GRACE_MS;
    const tick = new Int32Array(new SharedArrayBuffer(4));
    for (let waited = 0; waited < grace && found.some((s) => s.members.length); waited += GRACE_STEP_MS) {
      Atomics.wait(tick, 0, 0, GRACE_STEP_MS);
      this.refresh(found);
    }
  }

  /** Keeps the members that still run as the same process; grow also adds what they have started since. */
  private refresh(found: Leftover[], rows = this.procs(found.flatMap((s) => s.members.map((m) => m.pid)), false), grow = false): void {
    const live = new Map(rows.map((p) => [key(p), p]));
    const children = grow ? childrenOf(rows) : null;
    const own = grow ? this.ownTree(rows, this.owner()) : null;
    for (const s of found) {
      s.members = s.members.filter((m) => live.has(key(m)));
      if (!children || !own) continue;
      const seen = new Set(s.members.map((m) => m.pid));
      for (const m of s.members) { // also visits the members added on the way
        for (const c of children.get(m.pid) ?? []) {
          if (seen.has(c.pid) || own.has(c.pid) || notASession(c)) continue;
          seen.add(c.pid);
          s.members.push({ pid: c.pid, start: c.start });
        }
      }
    }
  }

  private logEnded(s: Leftover, how: 'swept' | 'died-with-camp' | 'still-alive' | 'unread'): void {
    const ageSec = Math.max(0, Math.round((this.now() - s.startedAt) / 1000));
    this.log({ kind: 'session-leftover', agent: s.agent, pid: s.pid, startedAt: new Date(s.startedAt).toISOString(), ageSec, how, signal: s.signal });
  }

  /** The lifeline's unit name, started on first use and again when it was lost; null leaves the session unbound. */
  private lifelineUnit: string | null = null;
  private ensureLifeline(systemd: { startLifeline(unit: string): Lifeline | null }): string | null {
    if (this.lifeline?.alive()) return this.lifelineUnit;
    if (this.lifeline) this.log({ kind: 'session-lifeline-lost', unit: this.lifelineUnit });
    const unit = `camp-life-${this.stamp()}`;
    this.lifeline = systemd.startLifeline(unit);
    this.lifelineUnit = this.lifeline ? unit : null;
    if (!this.lifeline) this.log({ kind: 'session-lifeline-failed', unit });
    return this.lifelineUnit;
  }

  /** Unique for each unit, across owners too: the old unit can still be stopping when the next one starts. */
  private stamp(): string {
    const { pid, start } = this.owner();
    return `${pid}-${start}-${++this.seq}`;
  }

  private systemd(): { startLifeline(unit: string): Lifeline | null } | null {
    if (this.deps.systemd !== undefined) return this.deps.systemd;
    return agentScopeAvailable() ? { startLifeline } : null;
  }

  private owner(): ProcId & { startedAt: number } {
    if (this.deps.owner) return this.deps.owner;
    if (!this.self) {
      const [me] = readProcs([process.pid], false);
      this.self = me ? { pid: me.pid, start: me.start, startedAt: me.startedAt } : { pid: process.pid, start: 0, startedAt: this.now() };
    }
    return this.self;
  }

  private procs(pids?: readonly number[], identity?: boolean): ProcRow[] { return (this.deps.procs ?? readProcs)(pids, identity); }
  private now(): number { return (this.deps.now ?? Date.now)(); }
  private log(row: Record<string, unknown>): void { try { this.deps.log(row); } catch (e) { console.error('[agent-session] log:', e); } }

  private forget(gone: readonly ProcId[]): void {
    const keys = new Set(gone.map(key));
    const ledger = this.readLedger();
    const kept = ledger.filter((e) => !keys.has(key(e)));
    if (kept.length !== ledger.length) this.writeLedger(kept);
  }

  private readLedger(): LedgerEntry[] {
    try {
      const rows: unknown = JSON.parse(readFileSync(this.deps.ledgerFile, 'utf8'));
      return Array.isArray(rows) ? rows.filter((e): e is LedgerEntry => typeof e?.agent === 'string' && Number.isInteger(e.pid) && Number.isInteger(e.start) && Number.isFinite(e.startedAt)) : [];
    } catch { return []; } // no ledger, or a torn one: the sweep reads the processes themselves
  }

  private writeLedger(rows: LedgerEntry[]): void {
    const tmp = `${this.deps.ledgerFile}.${process.pid}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(rows)); renameSync(tmp, this.deps.ledgerFile); } catch (e) { console.error('[agent-session] ledger:', e); }
  }
}

/** Whether p was running when the owner started. The same /proc tick counts: an owner cannot start a child in its own first tick. */
function startedBy(p: ProcId, owner: ProcId): boolean {
  return p.start <= owner.start;
}

function childrenOf(all: ProcRow[]): Map<number, ProcRow[]> {
  const out = new Map<number, ProcRow[]>();
  for (const p of all) { const l = out.get(p.ppid); if (l) l.push(p); else out.set(p.ppid, [p]); }
  return out;
}

/** The scope of one agent session: its processes are all the session's. */
function isSessionScope(cgroup: string): boolean {
  return cgroup.includes(`/${AGENT_SLICE}/`) && /\.scope$/.test(cgroup) && !/\/camp-job-[^/]*$/.test(cgroup);
}

/** An agent's identity in the env, but work that Camp or Lime owns: a Unity run, a Camp job, a restart of Camp, Camp's AppImage.
 *  The command must be the program itself: an agent's prompt, which is in its arguments, names these tools too. */
function notASession(p: ProcRow): boolean {
  return p.env.MD_UNITY_OUT !== undefined
    || p.cgroup.includes('/unity.slice/')
    || /\/camp-job-[^/]*\.scope$/.test(p.cgroup)
    || /^(\S*python[\d.]*\s+(-\S+\s+)*)?\S*camp-restart(\s|$)/.test(p.args)
    || /^\S*\.AppImage(\s|$)/.test(p.args);
}

/** This user's processes from /proc, zombies left out. */
function readProcs(pids?: readonly number[], identity = true): ProcRow[] {
  if (!LINUX) return [];
  const uid = process.getuid?.();
  const read = (pid: number, name: string): string => { try { return readFileSync(`/proc/${pid}/${name}`, 'utf8'); } catch { return ''; } };
  const bootedAt = Date.now() - Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000;
  const out: ProcRow[] = [];
  for (const pid of pids ?? readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number)) {
    try { if (statSync(`/proc/${pid}`).uid !== uid) continue; } catch { continue; }
    const stat = read(pid, 'stat');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // f[0] is field 3, the state
    if (!stat || f[0] === 'Z' || f[0] === 'X') continue;
    const start = Number(f[19]);
    out.push({
      pid, ppid: Number(f[1]), start, startedAt: Math.floor(bootedAt + (start * 1000) / TICKS_PER_SEC),
      args: '', env: {},
      cgroup: /^0::(.*)$/m.exec(read(pid, 'cgroup'))?.[1] ?? ''
    });
  }
  return identity ? identified(out) : out;
}

/** The rows with their command line and environment, without those that ended while being read. */
function identified(rows: ProcRow[]): ProcRow[] {
  const gone = new Set<ProcRow>();
  const unread = settle(rows, (row) => {
    const environ = readProcBytes(row.pid);
    const cmdline = readProcBytes(row.pid, 'cmdline');
    if (environ === 'gone' || cmdline === 'gone') { gone.add(row); return true; }
    if (environ !== 'unsettled') {
      for (const kv of environ.toString('utf8').split('\0')) { const i = kv.indexOf('='); if (i > 0) row.env[kv.slice(0, i)] = kv.slice(i + 1); }
    }
    if (cmdline !== 'unsettled') row.args = cmdline.toString('utf8').replace(/\0/g, ' ').trim();
    return environ !== 'unsettled' && cmdline !== 'unsettled';
  });
  for (const row of unread) row.unread = true;
  return rows.filter((r) => !gone.has(r));
}

/** A scope that runs `cat` on a pipe only this process writes to. The pipe closes when this process ends, however it
 *  ends; cat then exits, the scope with it, and systemd stops every scope bound to it. Blocks until the scope is up:
 *  it says so on a fifo, which reads as closed at once when systemd-run failed. */
function startLifeline(unit: string): Lifeline | null {
  const dir = campTempDir('lifeline');
  const fds: number[] = [];
  try {
    const fifo = join(dir, 'up');
    if (spawnSync('mkfifo', ['-m', '600', fifo], { stdio: 'ignore' }).status !== 0) return null;
    const hold = openSync(fifo, constants.O_RDWR); fds.push(hold);
    const from = openSync(fifo, constants.O_RDONLY); fds.push(from);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !IDENTITY_ENV.includes(k)));
    const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--slice=${AGENT_SLICE}`, `--unit=${unit}`, '--',
      'sh', '-c', 'echo up; exec cat >/dev/null'], { stdio: ['pipe', hold, 'ignore'], env, cwd: '/', detached: true });
    child.on('error', (e) => console.error('[agent-session] lifeline:', e));
    child.stdin?.on('error', () => { /* cat ended; alive() reports it */ });
    closeSync(hold); fds.shift();
    const up = spawnSync('head', ['-n1'], { stdio: [from, 'pipe', 'ignore'], encoding: 'utf8', timeout: LIFELINE_START_TIMEOUT_MS });
    if (child.pid === undefined || up.stdout?.trim() !== 'up') { child.stdin?.destroy(); child.kill('SIGKILL'); return null; }
    child.unref();
    (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    // systemd-run execs its command in place, so child.pid is cat's.
    return { alive: () => child.exitCode === null && child.signalCode === null && readProcs([child.pid as number], false).length === 1 };
  } catch (e) {
    console.error('[agent-session] lifeline:', e);
    return null;
  } finally {
    for (const fd of fds) try { closeSync(fd); } catch { /* closed */ }
    removeTreeSync(dir);
  }
}

/** A terminal that is no agent (the plain shell): the capped scope, not bound and never swept. */
export function inTerminalScope(file: string, args: string[]): { file: string; args: string[] } {
  return inAgentScope(file, args, AGENT_PRIORITY);
}

/** No hive is open, so there is no agent identity and nothing to sweep: the capped scope only. */
const NO_HIVE: SessionGate = {
  prepare: (req) => ({ ok: true, ...inAgentScope(req.file, req.args, AGENT_PRIORITY), env: req.env }),
  started: () => {},
  ended: () => {}
};

let configured: AgentSessions | null = null;

export function configureAgentSessions(sessions: AgentSessions | null): void { configured = sessions; }
export function agentSessions(): SessionGate { return configured ?? NO_HIVE; }
/** The hive the sessions belong to now, or null. */
export function agentSessionsHive(): string | null { return configured?.deps.hiveRoot ?? null; }
