/**
 * Credits jobs: a Camp-side runner for an agent's node script that bills the stored
 * Console key (apikey:anthropic) and nothing else. Lime's promotional API credit covers
 * the Messages API and Agent SDK but not the Claude Code CLI, so work that must spend it
 * runs here, never on the claude CLI.
 *
 * An allowed agent drops agents/<id>/credits-requests/<job>.json: {script, timeoutSec?}.
 * The script runs under node with a minimal env plus CAMP_CONSOLE_KEY. The key never
 * reaches the agent: it is redacted from stdout/stderr, the result and every notice. A
 * script reports each API call by printing `CREDITS_USAGE {json}`; each such line is
 * logged to log.jsonl. With no stored key the job is refused: there is no fallback.
 */

import type { SessionCostMeter } from './sdkSessionCost';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute, basename } from 'node:path';
import { JAIL_BWRAP, withJail, type JailPlan } from './agentJail';
import { agentSessions } from './agentSession';
/** Cards 1480/1454: a reply whose REVIEW block is a billing error and whose usage row says is_error (review prose quoting the text has is_error false). merge-review.mjs then throws the same error, so the exit code may be 1. */
export function isCreditRefusalReply(out: string): boolean {
  const block = /REVIEW_BEGIN\n([\s\S]*?)\nREVIEW_END/.exec(out);
  if (!block || !isBillingError(block[1])) return false;
  return out.split('\n').some((l) => {
    if (!l.startsWith('CREDITS_USAGE ')) return false;
    try { return (JSON.parse(l.slice('CREDITS_USAGE '.length)) as { is_error?: unknown }).is_error === true; } catch { return false; }
  });
}

import { isBillingError, type CreditsLedger, type CreditsSpendKind } from './creditsLedger';

export const CREDITS_JOB_KEY_ENV = 'CAMP_CONSOLE_KEY';
export const CREDITS_JOB_DEFAULT_TIMEOUT_SEC = 300;
export const CREDITS_JOB_MAX_TIMEOUT_SEC = 1800;
const USAGE_PREFIX = 'CREDITS_USAGE ';
/** Captured output keeps the first HEAD_CAP and the last TAIL_CAP chars: the WORKER_RESULT_* / CREDITS_USAGE lines print last. */
const HEAD_CAP = 500_000;
const TAIL_CAP = 500_000;
const KEPT_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR'];

export interface CreditsJobDeps {
  hiveRoot: () => string;
  agent: (id: string) => { cwd: string; extraDirs: string[] } | null;
  allowed: (id: string) => boolean;
  getKey: () => string | undefined | null;
  notify: (id: string, subject: string, body: string) => void;
  log: (event: Record<string, unknown>) => void;
  resultsRoot: () => string;
  parentEnv?: () => Record<string, string | undefined>;
  nodeBin?: () => { bin: string; env: Record<string, string> };
  /** The credit ledger: refuses a job that asks for more than is left, records spend, learns of a billing error. */
  ledger?: () => Pick<CreditsLedger, 'refusal' | 'record' | 'exhaust' | 'reserveRefusal'>;
  /** The bubblewrap binary a jailed run spawns through (agentJail.ts JAIL_BWRAP). */
  jailBin?: () => string;
}

/** runCamp extras: bill the usage rows to a worker, and stream redacted output as it arrives. */
export interface CampRunOptions {
  agentId?: string;
  /** Kills the child when it aborts; the run then resolves `aborted`. */
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
  /** The job's rows carry a resumed session's cumulative cost: log and charge only each row's delta. */
  cumulativeSessions?: Pick<SessionCostMeter, 'delta'>;
  /** What the spend is for; only a merge review may run while the credit is reserved for them (creditsReservedFor). */
  kind?: CreditsSpendKind;
  /** The card a merge review read; recorded on its cost-ledger row. */
  cardId?: string;
  /** Run the node script inside this worker jail (a sandboxed agent-sdk worker, card 3122). */
  jail?: JailPlan;
}

interface JobResult { ok: boolean; jobId: string; exitCode?: number | null; reason?: string; durationSec?: number; usageCalls?: number }

function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Head + rolling tail capture; the middle of a chatty run is dropped, never the end. */
export class TailCappedOutput {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(private readonly headCap = HEAD_CAP, private readonly tailCap = TAIL_CAP) {}

  append(text: string): void {
    let rest = text;
    if (this.head.length < this.headCap) {
      const room = this.headCap - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    if (!rest) return;
    this.tail += rest;
    if (this.tail.length > this.tailCap * 2) {
      const cut = this.tail.length - this.tailCap;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  toString(): string {
    let tail = this.tail;
    if (tail.length > this.tailCap) { this.dropped += tail.length - this.tailCap; tail = tail.slice(-this.tailCap); this.tail = tail; }
    return this.dropped ? `${this.head}\n[... ${this.dropped} chars truncated ...]\n${tail}` : this.head + tail;
  }
}

/** Redacts `key` from a text stream across chunk boundaries: holds back the last key.length-1 chars until more arrives. */
export class KeyRedactor {
  private readonly decoder = new StringDecoder('utf8');
  private held = '';
  constructor(private readonly key: string) {}

  private scrub(text: string): string { return this.key ? text.split(this.key).join('[key]') : text; }

  push(chunk: Buffer | string): string {
    const text = this.held + (typeof chunk === 'string' ? chunk : this.decoder.write(chunk));
    const clean = this.scrub(text);
    // Hold back only a trailing run that could be the start of the key.
    let keep = 0;
    for (let n = Math.min(this.key.length - 1, clean.length); n > 0; n--) {
      if (clean.endsWith(this.key.slice(0, n))) { keep = n; break; }
    }
    this.held = clean.slice(clean.length - keep);
    return clean.slice(0, clean.length - keep);
  }

  flush(): string {
    const rest = this.scrub(this.held + this.decoder.end());
    this.held = '';
    return rest;
  }
}

function realOr(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

export class CreditsJobBroker {
  private readonly running = new Set<string>();

  constructor(private readonly deps: CreditsJobDeps) {}

  /** Runs every pending request once; resolves when the jobs it started finish. */
  async tick(): Promise<void> {
    const agentsDir = join(this.deps.hiveRoot(), 'agents');
    let ids: string[] = [];
    try { ids = readdirSync(agentsDir); } catch { return; }
    const jobs: Promise<void>[] = [];
    for (const agentId of ids) {
      const dir = join(agentsDir, agentId, 'credits-requests');
      if (this.deps.allowed(agentId)) { try { mkdirSync(dir, { recursive: true }); } catch { /* retried next tick */ } }
      let files: string[] = [];
      try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
      for (const f of files) {
        const file = join(dir, f);
        if (this.running.has(file)) continue;
        this.running.add(file);
        jobs.push(this.handle(agentId, file).finally(() => this.running.delete(file)));
      }
    }
    await Promise.all(jobs);
  }

  /** Runs a Camp-owned node script on the stored key, outside any agent folder; returns the redacted stdout. */
  async runCamp(script: string, args: string[], timeoutSec: number, jobId: string, opts: CampRunOptions = {}): Promise<{ ok: boolean; stdout: string; costUsd?: number; aborted?: boolean; creditRefused?: boolean }> {
    const key = this.deps.getKey();
    if (!key) return { ok: false, stdout: 'no Console key is stored as apikey:anthropic' };
    const why = this.deps.ledger?.().refusal() ?? this.reserveRefusal(opts.kind ?? 'camp-job', opts.agentId ?? 'camp', jobId);
    if (why) return { ok: false, stdout: `refused: ${why}` };
    const { code, out, timedOut, aborted } = await this.exec(script, args, Math.min(CREDITS_JOB_MAX_TIMEOUT_SEC, timeoutSec), key, opts.agentId ?? null, opts.onData, opts.signal, opts.jail);
    const metered = { costUsd: 0 };
    this.logUsage(out, opts.agentId ?? 'camp', jobId, opts.cumulativeSessions, metered, opts.kind === 'merge-review' ? { cardId: opts.cardId } : undefined);
    if (code !== 0 && isBillingError(out)) this.deps.ledger?.().exhaust(`camp job ${jobId} output reported a billing error`);
    const creditRefused = !timedOut && !aborted && isCreditRefusalReply(out);
    if (creditRefused) this.deps.ledger?.().exhaust(`camp job ${jobId} reply was a credit refusal`);
    return { ok: !timedOut && !aborted && code === 0 && !creditRefused, ...(creditRefused ? { creditRefused: true } : {}), stdout: out, ...(aborted ? { aborted: true } : {}), ...(opts.cumulativeSessions ? { costUsd: metered.costUsd } : {}) };
  }

  /** The promo-credit reserve's refusal for a spend of this kind, logged with the job; null when the spend may run. */
  private reserveRefusal(kind: CreditsSpendKind, agentId: string, jobId: string): string | null {
    const why = this.deps.ledger?.().reserveRefusal?.(kind) ?? null;
    if (why) this.deps.log({ kind: 'credits-reserve-refused', agentId, jobId, spend: kind, error: why });
    return why;
  }

  /** A merge review's usage row in cost-ledger.jsonl, under the agent it ran for (card 2441: the reviewer), with its card. */
  private appendCostLedgerRow(u: Record<string, unknown>, agentId: string, jobId: string, cost: unknown, cardId?: string): void {
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const row = {
      agent_id: agentId, session_id: jobId, ts: Date.now(),
      input: n(u.input_tokens), output: n(u.output_tokens), cache_read: n(u.cache_read_input_tokens), cache_creation: n(u.cache_creation_input_tokens),
      model: typeof u.model === 'string' ? u.model : '', usd: n(cost), ...(cardId ? { card: cardId } : {})
    };
    try { appendFileSync(join(this.deps.hiveRoot(), 'cost-ledger.jsonl'), JSON.stringify(row) + '\n'); } catch { /* the log.jsonl row still records it */ }
  }

  private logUsage(clean: string, agentId: string, jobId: string, meter?: Pick<SessionCostMeter, 'delta'>, metered?: { costUsd: number }, costLedger?: { cardId?: string }): number {
    let calls = 0;
    for (const line of clean.split('\n')) {
      if (!line.startsWith(USAGE_PREFIX)) continue;
      try {
        const u = JSON.parse(line.slice(USAGE_PREFIX.length));
        if (u && typeof u === 'object' && !Array.isArray(u)) {
          const row = u as { cost_usd?: unknown; session_id?: unknown };
          let cost: unknown = row.cost_usd;
          let extra: Record<string, unknown> = {};
          if (meter && typeof row.session_id === 'string' && row.session_id && typeof row.cost_usd === 'number') {
            cost = meter.delta(row.session_id, row.cost_usd);
            extra = { cost_usd: cost, cumulative_cost_usd: row.cost_usd };
          }
          // Whatever the ledger is charged for a row, the returned wake cost includes: attributed deltas and raw unattributed cost alike.
          if (metered && typeof cost === 'number' && Number.isFinite(cost)) metered.costUsd += cost;
          this.deps.log({ ...u, ...extra, kind: 'credits-usage', agentId, jobId });
          if (costLedger) this.appendCostLedgerRow(u as Record<string, unknown>, agentId, jobId, cost, costLedger.cardId);
          this.deps.ledger?.().record(cost);
          if (isBillingError((u as { error?: unknown }).error)) this.deps.ledger?.().exhaust(`job ${jobId} (${agentId}): ${String((u as { error?: unknown }).error)}`);
          calls++;
        }
      } catch { /* not usage */ }
    }
    return calls;
  }

  /** Spawns the script as a session of agentId (null: Camp's own) with the minimal env plus the key; the returned output has the key redacted. */
  private async exec(script: string, args: string[], timeoutSec: number, key: string, agentId: string | null, onData?: (chunk: string) => void, signal?: AbortSignal, jail?: JailPlan): Promise<{ code: number | null; out: string; timedOut: boolean; aborted: boolean }> {
    const parent = (this.deps.parentEnv ?? ((): Record<string, string | undefined> => process.env))();
    const node = this.deps.nodeBin?.() ?? { bin: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
    const env: Record<string, string> = { ...node.env };
    for (const k of KEPT_ENV) if (parent[k]) env[k] = parent[k] as string;
    env[CREDITS_JOB_KEY_ENV] = key;
    const run = withJail(node.bin, [script, ...args], jail, this.deps.jailBin?.() ?? JAIL_BWRAP);
    const sessions = agentSessions();
    const session = sessions.prepare({ agentId, ...run, env });
    if (!session.ok) return { code: null, out: session.error, timedOut: false, aborted: false };
    const r = await new Promise<{ code: number | null; out: string; timedOut: boolean; aborted: boolean }>((resolve) => {
      let aborted = false;
      const out = new TailCappedOutput();
      let spawnError = '';
      let timedOut = false;
      const child = spawn(session.file, session.args, { cwd: join(script, '..'), env: session.env, stdio: ['ignore', 'pipe', 'pipe'] });
      const pid = child.pid;
      if (agentId && pid !== undefined) sessions.started({ agentId, pid, unit: session.unit });
      const emit = (clean: string): void => {
        if (!clean) return;
        out.append(clean);
        try { onData?.(clean); } catch { /* a sink must not kill the run */ }
      };
      const redactors = [new KeyRedactor(key), new KeyRedactor(key)];
      child.stdout.on('data', (b: Buffer) => emit(redactors[0].push(b)));
      child.stderr.on('data', (b: Buffer) => emit(redactors[1].push(b)));
      const onAbort = (): void => { aborted = true; child.kill('SIGKILL'); };
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutSec * 1000);
      child.on('error', (e) => { spawnError += `spawn error: ${e.message}\n`; });
      child.on('close', (c) => {
        clearTimeout(timer);
        if (agentId && pid !== undefined) sessions.ended(pid);
        signal?.removeEventListener('abort', onAbort);
        for (const r of redactors) emit(r.flush());
        if (spawnError) out.append(spawnError);
        resolve({ code: c, out: out.toString(), timedOut, aborted });
      });
    });
    return { ...r, out: r.out.split(key).join('[key]') };
  }

  private async handle(agentId: string, file: string): Promise<void> {
    const jobId = basename(file, '.json').replace(/[^A-Za-z0-9._-]/g, '_') || 'job';
    let req: { script?: unknown; timeoutSec?: unknown; args?: unknown } = {};
    try { req = JSON.parse(readFileSync(file, 'utf8')); } catch { /* reported below */ }
    const doneDir = join(file, '..', '.done');
    try { mkdirSync(doneDir, { recursive: true }); renameSync(file, join(doneDir, basename(file))); } catch { try { rmSync(file); } catch { /* gone */ } }
    const outDir = join(this.deps.resultsRoot(), agentId, jobId);
    mkdirSync(outDir, { recursive: true });
    const refuse = (reason: string): void => {
      const result: JobResult = { ok: false, jobId, reason };
      writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2));
      this.deps.log({ kind: 'credits-job', agentId, jobId, ok: false, reason });
      this.deps.notify(agentId, `credits job ${jobId} refused`, `${reason}\nResult: ${outDir}`);
    };

    if (!this.deps.allowed(agentId)) return refuse('agent is not allowed to run credits jobs');
    const key = this.deps.getKey();
    if (!key) return refuse('no Console key is stored as apikey:anthropic; a credits job never falls back to the subscription');
    const ws = this.deps.agent(agentId);
    if (!ws) return refuse('unknown agent');
    if (typeof req.script !== 'string' || !isAbsolute(req.script) || !existsSync(req.script)) {
      return refuse('script must be an absolute path to an existing file');
    }
    const why = this.deps.ledger?.().refusal() ?? this.reserveRefusal('credits-job', agentId, jobId);
    if (why) return refuse(why);
    const script = realOr(req.script);
    const roots = [ws.cwd, ...ws.extraDirs, join(this.deps.hiveRoot(), 'agents', agentId)].map(realOr);
    if (!roots.some((r) => within(r, script))) return refuse('script is outside the agent folders');

    const timeoutSec = Math.min(
      CREDITS_JOB_MAX_TIMEOUT_SEC,
      typeof req.timeoutSec === 'number' && req.timeoutSec > 0 ? req.timeoutSec : CREDITS_JOB_DEFAULT_TIMEOUT_SEC
    );
    const args = Array.isArray(req.args) ? req.args.filter((a): a is string => typeof a === 'string') : [];
    const started = Date.now();
    const { code, out, timedOut } = await this.exec(script, args, timeoutSec, key, agentId);
    const clean = out;
    writeFileSync(join(outDir, 'stdout.txt'), clean);

    const calls = this.logUsage(clean, agentId, jobId);
    const ok = !timedOut && code === 0;
    if (!ok && isBillingError(clean)) this.deps.ledger?.().exhaust(`job ${jobId} (${agentId}) output reported a billing error`);
    const result: JobResult = {
      ok, jobId, exitCode: code, durationSec: Math.round((Date.now() - started) / 100) / 10, usageCalls: calls,
      ...(timedOut ? { reason: `timed out after ${timeoutSec}s` } : {})
    };
    writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2));
    this.deps.log({ kind: 'credits-job', agentId, jobId, ok, exitCode: code, usageCalls: calls, ...(result.reason ? { reason: result.reason } : {}) });
    this.deps.notify(agentId, `credits job ${jobId} ${ok ? 'finished' : 'failed'}`, `${result.reason ?? `exit ${code}`}; ${calls} usage line(s).\nResult: ${outDir}`);
  }
}
