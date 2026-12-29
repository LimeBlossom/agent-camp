/**
 * Card 2493: long jobs run outside the worker's session. A worker files a job with the camp_helper
 * `request_job` tool (or writes agents/<id>/job-requests/<jobId>.json itself), ends its turn, and the
 * JobRunner runs the command inside the agent's own jail, off Camp's main thread. The result is a
 * jobResults entry on the card and a card move to todo, which starts a fresh session (hive.recordJobResult).
 * A Unity job is not run here: request_job files it into the Unity broker's queue.
 */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isJobKind, type JobKind, type JobResult } from '../shared/jobResults';
import { cardResultRefusal, unityWaitingCardIds } from './unityBroker';
import { jobScopeUnit } from './agentScope';
import { isCardBlocked } from '../shared/waitingOn';
import { JOB_FAILURE_TAIL_CHARS, JOB_MAX_CONCURRENT_DEFAULT, JOB_REQUESTS_DIR, JOB_RESULTS_DIR, JOB_TIMEOUT_SEC_DEFAULT, JOB_TIMEOUT_SEC_MAX, type JobRequest } from './jobRequest';
export { JOB_FAILURE_TAIL_CHARS, REQUEST_JOB_TOOL } from './jobRequest';

const KILL_GRACE_MS = 10_000;
const MS_PER_SEC = 1000;
const JOB_ID_PATTERN = /[^A-Za-z0-9._-]/g;

export interface JobRunnerDeps {
  hiveRoot(): string | null;
  /** The agent's working folder, where a job with no cwd runs. */
  agentCwd(agentId: string): string;
  /** Wraps argv in the agent's jail. Throws when the jail cannot be planned: the job then fails, never runs unjailed. */
  wrap(agentId: string, argv: string[], cwd: string): { file: string; args: string[] };
  card(id: string): Record<string, unknown> | null;
  activeCardsOf(agentId: string): string[];
  jobStarted(agentId: string, cardId: string, jobId: string): boolean;
  jobResult(agentId: string, cardId: string, entry: JobResult, move: boolean): 'moved' | 'recorded' | 'not-applied';
  notify(agentId: string, subject: string, body: string, cardId?: string): void;
  log(event: Record<string, unknown>): void;
  now?(): number;
  maxConcurrent?(): number | undefined;
  /** Moves a wrapped job into its own named cgroup scope (and background priority); null runs it in Camp's. */
  scope?(unit: string, file: string, args: string[]): { file: string; args: string[] } | null;
  /** SIGKILLs everything left in the job's scope. Called on timeout, on exit, and on recovery after a Camp restart. */
  killScope?(unit: string): void;
}

interface Running { agentId: string; jobId: string; done: Promise<void> }

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** The tail of a failed job's output, cut at a line start, at most JOB_FAILURE_TAIL_CHARS. */
export function failureTail(output: string): string {
  const text = output.replace(/\s+$/, '');
  if (text.length <= JOB_FAILURE_TAIL_CHARS) return text;
  const cut = text.slice(-JOB_FAILURE_TAIL_CHARS);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

export class JobRunner {
  private readonly running = new Map<string, Running>();
  /** Jobs whose result already reached the card or the worker, so a later throw in finish() does not deliver twice. */
  private readonly delivered = new Set<string>();

  constructor(private readonly deps: JobRunnerDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Starts queued jobs: one per agent, at most maxConcurrent across the floor. */
  async tick(): Promise<void> {
    const root = this.deps.hiveRoot();
    if (!root) return;
    let agents: string[] = [];
    try { agents = readdirSync(join(root, 'agents')); } catch { return; }
    const cap = Math.max(1, this.deps.maxConcurrent?.() ?? JOB_MAX_CONCURRENT_DEFAULT);
    for (const agentId of agents) {
      if (this.running.size >= cap) return;
      if ([...this.running.values()].some((r) => r.agentId === agentId)) continue;
      const queue = join(root, 'agents', agentId, JOB_REQUESTS_DIR);
      let files: string[] = [];
      try { files = readdirSync(queue).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
      if (files.length) this.start(root, agentId, join(queue, files[0]));
    }
  }

  /** Resolves once every job started so far has finished (tests, and a clean quit). Awaits each job once, so a stuck entry cannot spin the microtask queue. */
  async settled(): Promise<void> {
    for (const [key, r] of [...this.running]) {
      await r.done;
      if (this.running.get(key) === r) this.running.delete(key);
    }
  }

  private unitOf(agentId: string, jobId: string): string { return jobScopeUnit(agentId, jobId); }

  /** Kills every job's scope; for a quitting Camp, so no job outlives the process that bounds it. */
  killAll(): void {
    for (const r of this.running.values()) this.deps.killScope?.(this.unitOf(r.agentId, r.jobId));
  }

  /** A job left in .running by a Camp that quit has no run any more: it fails and reports to its card. */
  async recover(): Promise<void> {
    const root = this.deps.hiveRoot();
    if (!root) return;
    let agents: string[] = [];
    try { agents = readdirSync(join(root, 'agents')); } catch { return; }
    for (const agentId of agents) {
      const runningDir = join(root, 'agents', agentId, JOB_REQUESTS_DIR, '.running');
      let files: string[] = [];
      try { files = readdirSync(runningDir).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const jobId = f.replace(/\.json$/, '');
        if (this.running.has(`${agentId}/${jobId}`)) continue;
        const path = join(runningDir, f);
        this.deps.killScope?.(this.unitOf(agentId, jobId));
        const req = (readJson(path) ?? {}) as Partial<JobRequest>;
        const dir = this.resultsDir(root, agentId, jobId);
        this.finishGuarded(root, agentId, jobId, path, req, dir, { ok: false, exitCode: null, reason: 'Camp restarted during the job; resubmit it', durationSec: 0, output: '' });
      }
    }
  }

  private resultsDir(root: string, agentId: string, jobId: string): string {
    return join(root, 'agents', agentId, JOB_RESULTS_DIR, jobId);
  }

  private start(root: string, agentId: string, queuedPath: string): void {
    const jobId = basename(queuedPath).replace(/\.json$/i, '').replace(JOB_ID_PATTERN, '-') || 'job';
    const runningDir = join(root, 'agents', agentId, JOB_REQUESTS_DIR, '.running');
    mkdirSync(runningDir, { recursive: true });
    const path = join(runningDir, `${jobId}.json`);
    try { renameSync(queuedPath, path); } catch { return; }
    const dir = this.resultsDir(root, agentId, jobId);
    mkdirSync(dir, { recursive: true });
    const raw = readJson(path);
    const req = (raw && typeof raw === 'object' ? raw : {}) as Partial<JobRequest>;
    const fail = (reason: string): void => {
      this.finishGuarded(root, agentId, jobId, path, req, dir, { ok: false, exitCode: null, reason, durationSec: 0, output: '' });
    };
    if (!req.kind || !isJobKind(req.kind) || (req.kind as string) === 'unity') return fail('kind must be test, build, bake or command (a Unity run goes to the Unity broker)');
    if (!Array.isArray(req.command) || !req.command.length || !req.command.every((a) => typeof a === 'string')) return fail('command must be a non-empty argv array');
    if (!req.cardId) {
      const active = this.deps.activeCardsOf(agentId);
      if (active.length === 1) {
        req.cardId = active[0];
        // Written back so a restart's recover() and the waiting-card scan still find the card this job holds.
        try { writeFileSync(path, JSON.stringify({ ...req, cardId: req.cardId })); } catch { /* recover() then reports it with no card */ }
      }
    }
    if (req.cardId) {
      const card = this.deps.card(req.cardId);
      if (card && card.assignee === agentId && !card.unityBroker && !isCardBlocked(card, [])) this.deps.jobStarted(agentId, req.cardId, jobId);
    }
    const cwd = req.cwd || this.deps.agentCwd(agentId);
    let wrapped: { file: string; args: string[] };
    try { wrapped = this.deps.wrap(agentId, req.command, cwd); } catch (e) {
      return fail(`the agent jail could not be planned: ${e instanceof Error ? e.message : String(e)}`);
    }
    const unit = this.unitOf(agentId, jobId);
    const scoped = this.deps.scope?.(unit, wrapped.file, wrapped.args);
    if (scoped) wrapped = scoped;
    const timeoutSec = Math.min(Math.max(1, Number(req.timeoutSec) || JOB_TIMEOUT_SEC_DEFAULT), JOB_TIMEOUT_SEC_MAX);
    const logPath = join(dir, 'output.log');
    const started = this.now();
    // A start that throws (openSync, or spawn on a bad argv such as a NUL byte) finishes the job here and never takes a slot.
    let startFailed = false;
    const done = new Promise<void>((resolve) => {
      let fd: number | undefined;
      let child: ReturnType<typeof spawn>;
      try {
        fd = openSync(logPath, 'w');
        child = spawn(wrapped.file, wrapped.args, { cwd, detached: true, stdio: ['ignore', fd, fd] });
      } catch (e) {
        startFailed = true;
        if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
        this.finishGuarded(root, agentId, jobId, path, req, dir, { ok: false, exitCode: null, reason: `could not start: ${String(e)}`, durationSec: 0, output: '' });
        resolve();
        return;
      }
      const logFd = fd;
      let timedOut = false;
      let hardKill: NodeJS.Timeout | undefined;
      const killGroup = (sig: NodeJS.Signals): void => {
        try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ }
        if (sig === 'SIGKILL') this.deps.killScope?.(unit);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        hardKill = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
      }, timeoutSec * MS_PER_SEC);
      let settledOnce = false;
      const settle = (code: number | null, err?: Error): void => {
        if (settledOnce) return;
        settledOnce = true;
        clearTimeout(timer);
        if (hardKill) clearTimeout(hardKill);
        killGroup('SIGKILL');
        try { closeSync(logFd); } catch { /* closed */ }
        let output = '';
        try { output = readFileSync(logPath, 'utf8'); } catch { /* none */ }
        const reason = err ? `could not start (${err.message})`
          : timedOut ? `timed out after ${timeoutSec}s; the process group was killed`
          : code !== 0 ? `exited with code ${code}` : undefined;
        this.finishGuarded(root, agentId, jobId, path, req, dir, {
          ok: !err && !timedOut && code === 0, exitCode: code, ...(reason ? { reason } : {}),
          durationSec: Math.round((this.now() - started) / 100) / 10, output, logPath
        });
        this.running.delete(`${agentId}/${jobId}`);
        resolve();
      };
      child.once('error', (e) => settle(null, e));
      child.once('exit', (code) => settle(code));
    });
    if (startFailed) return;
    this.running.set(`${agentId}/${jobId}`, { agentId, jobId, done });
    this.deps.log({ kind: 'job-start', agentId, jobId, jobKind: req.kind, cardId: req.cardId ?? null });
  }

  /** finish() writes files; a throw there must never skip the slot release or the resolve that settled() waits on. */
  private finishGuarded(root: string, agentId: string, jobId: string, requestPath: string, req: Partial<JobRequest>, dir: string,
    r: { ok: boolean; exitCode: number | null; reason?: string; durationSec: number; output: string; logPath?: string }): void {
    try { this.finish(root, agentId, jobId, requestPath, req, dir, r); } catch (e) {
      try { this.deps.log({ kind: 'job-finish-failed', agentId, jobId, error: String(e) }); } catch { /* logging must not throw either */ }
      if (!this.delivered.has(`${agentId}/${jobId}`)) this.deliverFinishFailure(root, agentId, jobId, requestPath, req, r, e);
    }
    this.delivered.delete(`${agentId}/${jobId}`);
  }

  /** finish() threw before the result reached the card or the worker: say so, with the job's outcome, so a waiting card is not left silent. */
  private deliverFinishFailure(root: string, agentId: string, jobId: string, requestPath: string, req: Partial<JobRequest>, r: { ok: boolean; reason?: string; durationSec: number }, e: unknown): void {
    const kind: JobKind = req.kind && isJobKind(req.kind) ? req.kind : 'command';
    const summary = `${kind} job ${jobId} ${r.ok ? 'passed' : 'failed'}${r.reason ? `: ${r.reason}` : ''}; Camp could not record its result files (${e instanceof Error ? e.message : String(e)})`;
    // The request leaves .running first, in its own try: it is what the waiting-card scan counts, so left there it keeps this
    // job's own card blocked, and recover() would re-run it at the next start (review of card lo9apw).
    try {
      const archiveDir = join(root, 'agents', agentId, JOB_REQUESTS_DIR, '.failed');
      mkdirSync(archiveDir, { recursive: true });
      renameSync(requestPath, join(archiveDir, basename(requestPath)));
    } catch { /* already archived, or the disk is the problem: the scan below still sees it */ }
    try {
      const card = req.cardId ? this.deps.card(req.cardId) : null;
      if (req.cardId && card?.unityBroker && cardResultRefusal(card, agentId) === null) {
        const entry: JobResult = { id: jobId, kind, ok: false, summary, logPath: null, resultPath: '', durationSec: r.durationSec, at: new Date(this.now()).toISOString() };
        if (this.deps.jobResult(agentId, req.cardId, entry, !unityWaitingCardIds(root, agentId).has(req.cardId)) !== 'not-applied') return;
      }
      this.deps.notify(agentId, `[job] ${jobId} ${r.ok ? 'passed' : 'failed'}`, summary, req.cardId);
    } catch (err) { console.error('[job] finish-failure delivery failed:', err); }
  }

  private finish(root: string, agentId: string, jobId: string, requestPath: string, req: Partial<JobRequest>, dir: string,
    r: { ok: boolean; exitCode: number | null; reason?: string; durationSec: number; output: string; logPath?: string }): void {
    mkdirSync(dir, { recursive: true });
    const failures = r.ok ? undefined : failureTail(r.output) || undefined;
    const resultPath = join(dir, 'result.json');
    const logPath = r.logPath && existsSync(r.logPath) ? r.logPath : null;
    writeFileSync(resultPath, JSON.stringify({ ok: r.ok, exitCode: r.exitCode, reason: r.reason ?? null, durationSec: r.durationSec, logPath, ...(failures ? { failures } : {}) }, null, 2) + '\n', 'utf8');
    const archiveDir = join(root, 'agents', agentId, JOB_REQUESTS_DIR, r.ok ? '.done' : '.failed');
    mkdirSync(archiveDir, { recursive: true });
    try { renameSync(requestPath, join(archiveDir, basename(requestPath))); } catch { /* already gone */ }
    this.deps.log({ kind: 'job-run', agentId, jobId, jobKind: req.kind ?? null, ok: r.ok, exitCode: r.exitCode, reason: r.reason ?? null, durationSec: r.durationSec, resultPath });
    const kind: JobKind = req.kind && isJobKind(req.kind) ? req.kind : 'command';
    const summary = `${kind} job ${jobId} ${r.ok ? 'passed' : 'failed'}${r.reason ? `: ${r.reason}` : ''}`;
    const card = req.cardId ? this.deps.card(req.cardId) : null;
    const refusal = !req.cardId ? 'no card' : !card?.unityBroker ? 'the job does not hold the card' : cardResultRefusal(card, agentId);
    if (req.cardId && refusal !== null) this.deps.log({ kind: 'job-card-not-moved', agentId, cardId: req.cardId, jobId, reason: refusal });
    if (req.cardId && refusal === null) {
      const move = !unityWaitingCardIds(root, agentId).has(req.cardId);
      const entry: JobResult = {
        id: jobId, kind, ok: r.ok, summary, ...(failures ? { failures } : {}),
        logPath, resultPath, durationSec: r.durationSec, at: new Date(this.now()).toISOString()
      };
      const out = this.deps.jobResult(agentId, req.cardId, entry, move);
      if (out !== 'not-applied') this.delivered.add(`${agentId}/${jobId}`);
      this.deps.log({ kind: 'job-result-to-card', agentId, cardId: req.cardId, reqId: jobId, jobKind: kind, ok: r.ok, outcome: out });
      if (out !== 'not-applied') return;
    }
    const body = [summary + '.', failures ? `Output tail:\n${failures}` : '', `Result: ${resultPath}`, logPath ? `Log: ${logPath}` : ''].filter(Boolean).join('\n');
    this.delivered.add(`${agentId}/${jobId}`);
    try { this.deps.notify(agentId, `[job] ${jobId} ${r.ok ? 'passed' : 'failed'}`, body, req.cardId); } catch (e) { console.error('[job] notify failed:', e); }
  }
}

