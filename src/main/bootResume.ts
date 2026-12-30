import { existsSync, readdirSync, renameSync } from 'fs';
import { join } from 'path';
import { agentClock } from './agentTime';
import { readRestartResume, RESTART_RESUME_FILE, type RestartResumeRow } from './restartResume';

// Card task-20261208164246-2418 (restart stage 1b): at boot, each agent stage 1a recorded
// (restartResume.ts) continues the same conversation with one prompt line while its record
// still matches; a miss starts today's fresh session from a handoff.md. Every record logs one
// restart-resume row, and the first resumed turn logs its cache split (restart-resume-cost).

/** The record once read, so a second boot never replays it. */
export const RESTART_RESUME_CONSUMED = 'restart-resume.consumed.json';
/** A record nobody spawned within this window logs not-woken and never resumes a later wake. */
export const RESUME_RECORD_TTL_MS = 30 * 60_000;
/** A resumed launch that exits this soon, with no hook event, is an engine that could not resume. */
export const RESUME_EXIT_WINDOW_MS = 2 * 60_000;
const SHORT_SHA_CHARS = 9;
const MS_PER_SEC = 1000;
/** A session id is a file name here, never a path. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;
/** The ids findCodexHomeForSession (index.ts) can resume; any other id would start fresh there. */
const CODEX_SESSION_ID = /^[0-9a-fA-F][0-9a-fA-F-]{15,}$/;

export type ResumeMiss = 'card-not-doing' | 'engine-changed' | 'no-session' | 'engine-unsupported' | 'no-transcript' | 'not-woken' | 'engine-exit' | 'engine-attach';
export type ResumeDecision = { resume: true } | { resume: false; miss: ResumeMiss };
export type TakeResult = { resume: true; sessionId: string; prompt: string } | { resume: false; miss: ResumeMiss };
/** One cost-ledger.jsonl row (hive.appendCostLedger). */
export interface LedgerRow { agent_id: string; session_id: string | null; ts: number; input: number; output: number; cache_read: number; cache_creation: number }
export interface CacheSplit { ts: number; cache_read: number; cache_creation: number; input: number; output: number }

/** The one line a resumed session is typed. */
export function resumePromptLine(i: { sha: string | null; atMs: number; cutTool: string | null; card: string | null }): string {
  const head = `Camp restarted${i.sha ? ` onto ${i.sha.slice(0, SHORT_SHA_CHARS)}` : ''} at ${agentClock(i.atMs)}.`;
  const next = i.card ? `continue card ${i.card}.` : 'continue where you left off.';
  if (i.cutTool) return `${head} If your last tool call (${i.cutTool}) was cut off, check its effect before repeating it, then ${next}`;
  return `${head} ${next[0].toUpperCase()}${next.slice(1)}`;
}

/** Whether a record resumes: a worker's card is still its doing card (the Boss has none), the engine is the
 *  one that recorded the session, the session id exists and the engine can reopen it, and its transcript is
 *  on disk (null: an engine Camp cannot check). */
export function decideResume(i: { record: RestartResumeRow; provider: string; doingCards: readonly string[]; transcriptFound: boolean | null }): ResumeDecision {
  const r = i.record;
  const miss = (m: ResumeMiss): ResumeDecision => ({ resume: false, miss: m });
  if (!r.isBoss && (!r.cardId || !i.doingCards.includes(r.cardId))) return miss('card-not-doing');
  if (i.provider !== r.engine) return miss('engine-changed');
  if (!r.sessionId) return miss('no-session');
  if (!r.resumable || i.transcriptFound === null) return miss('engine-unsupported');
  if (!i.transcriptFound) return miss('no-transcript');
  return { resume: true };
}

function dirsIn(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)); } catch { return []; }
}

function codexRolloutIn(sessions: string, sid: string): boolean {
  const stack = [sessions];
  while (stack.length) {
    const d = stack.pop() as string;
    let ents: import('fs').Dirent[];
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isDirectory()) stack.push(join(d, e.name));
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(`-${sid}.jsonl`)) return true;
    }
  }
  return false;
}

/** Whether the engine's conversation is still on disk; null for an engine Camp cannot check. */
export function transcriptFound(engine: string, sessionId: string, roots: { home: string; hiveRoot: string }): boolean | null {
  if (engine !== 'claude' && engine !== 'codex' && engine !== 'antigravity') return null;
  if (!SAFE_SESSION_ID.test(sessionId)) return false;
  if (engine === 'claude') return dirsIn(join(roots.home, '.claude', 'projects')).some((d) => existsSync(join(d, `${sessionId}.jsonl`)));
  if (engine === 'antigravity') return existsSync(join(roots.home, '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.db`));
  if (!CODEX_SESSION_ID.test(sessionId)) return false;
  return dirsIn(join(roots.hiveRoot, 'agents')).some((a) => codexRolloutIn(join(a, '.codex', 'sessions'), sessionId));
}

/** The restart-resume log row for one record. */
export function restartResumeRow(i: { record: RestartResumeRow; ok: boolean; miss: ResumeMiss | null; sha: string | null }) {
  const r = i.record;
  return {
    kind: 'restart-resume' as const, agentId: r.agentId, ok: i.ok, fallback: i.miss ?? null, engine: r.engine, sessionId: r.sessionId ?? null,
    card: r.cardId ?? null, cutTool: r.openTool?.name ?? null, cutToolAgeSec: r.openTool ? Math.round(r.openTool.openMs / MS_PER_SEC) : null, sha: i.sha
  };
}

const COUNTS = ['cache_read', 'cache_creation', 'input', 'output'] as const;

/** The first turn since \`sinceMs\` as the ledger delta from the session's last row before it. Ledger counts are
 *  cumulative per session; a count that went down restarted, so that row counts whole. */
export function firstTurnCache(rows: readonly LedgerRow[], sessionId: string, sinceMs: number): CacheSplit | null {
  const mine = rows.filter((r) => r.session_id === sessionId).sort((a, b) => a.ts - b.ts);
  const after = mine.find((r) => r.ts >= sinceMs);
  if (!after) return null;
  const before = [...mine].reverse().find((r) => r.ts < sinceMs);
  const reset = !before || COUNTS.some((k) => (after[k] ?? 0) < (before[k] ?? 0));
  const d = (k: typeof COUNTS[number]): number => (after[k] ?? 0) - (reset ? 0 : (before?.[k] ?? 0));
  return { ts: after.ts, cache_read: d('cache_read'), cache_creation: d('cache_creation'), input: d('input'), output: d('output') };
}

/** The kickoff a spawn result carries: a plain resume is never re-oriented, a boot resume is typed its line. */
export function resultKickoff(i: { kickoff: string | undefined; didResume: boolean; bootResumed: boolean }): string | undefined {
  return i.didResume && !i.bootResumed ? undefined : i.kickoff;
}

export interface BootResumeDeps {
  root: string | null;
  /** The running build's sha; the record's toSha when unknown. */
  sha: string | null;
  now(): number;
  log(row: Record<string, unknown>): void;
  transcriptFound(engine: string, sessionId: string): boolean | null;
  /** Writes agents/<id>/handoff.md when it is missing, so the fresh session knows where things stood. */
  ensureHandoff(agentId: string, record: RestartResumeRow): Promise<void>;
  readLedger(): readonly LedgerRow[];
  /** The id an agent has now, for the one a ledger row was written with. */
  mapId?(id: string): string;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

interface Resumed { record: RestartResumeRow; takenAtMs: number; launchedAtMs: number | null; hooked: boolean; costLogged: boolean }

/** The boot's resume records: read once, taken once per agent by its first spawn. */
export class BootResume {
  private records = new Map<string, RestartResumeRow>();
  private resumed = new Map<string, Resumed>();
  private bootAtMs = 0;
  private sha: string | null = null;
  private timer: unknown = null;

  constructor(private deps: BootResumeDeps) {}

  /** Reads the record, renames it out of the way and arms the one expiry timer; returns how many rows it holds. */
  load(): number {
    const root = this.deps.root;
    if (!root) return 0;
    const file = readRestartResume(root);
    if (!file) return 0;
    try { renameSync(join(root, RESTART_RESUME_FILE), join(root, RESTART_RESUME_CONSUMED)); } catch (e) { this.deps.log({ kind: 'restart-resume-consume-failed', error: String(e) }); }
    this.sha = this.deps.sha ?? file.toSha ?? null;
    this.bootAtMs = this.deps.now();
    for (const a of file.agents) if (a && typeof a.agentId === 'string' && a.agentId) this.records.set(a.agentId, a);
    if (this.records.size) this.timer = this.deps.setTimer(() => this.expire(), RESUME_RECORD_TTL_MS);
    return this.records.size;
  }

  /** The record a spawn of this agent would take, or null. */
  pending(agentId: string): RestartResumeRow | null {
    return this.records.get(agentId) ?? null;
  }

  /** Decides one agent's first spawn after the boot and logs its restart-resume row; null when it has no record. */
  async take(agentId: string, ctx: { provider: string; doingCards: readonly string[]; attachable?: (sessionId: string, cwd: string | undefined) => boolean }): Promise<TakeResult | null> {
    const record = this.records.get(agentId);
    if (!record) return null;
    this.records.delete(agentId);
    if (!this.records.size && this.timer != null) { this.deps.clearTimer(this.timer); this.timer = null; }
    let d = decideResume({ record, provider: ctx.provider, doingCards: ctx.doingCards, transcriptFound: true });
    if (d.resume) d = decideResume({ record, provider: ctx.provider, doingCards: ctx.doingCards, transcriptFound: this.deps.transcriptFound(record.engine, record.sessionId as string) });
    // The engine branch attaches after ensureAgent has built the start prompt, so a session it cannot attach falls back here.
    if (d.resume && ctx.attachable && !ctx.attachable(record.sessionId as string, record.cwd)) d = { resume: false, miss: 'engine-attach' };
    this.deps.log(restartResumeRow({ record, ok: d.resume, miss: d.resume ? null : d.miss, sha: this.sha }));
    if (!d.resume) {
      await this.handoff(agentId, record);
      return d;
    }
    this.resumed.set(agentId, { record, takenAtMs: this.deps.now(), launchedAtMs: null, hooked: false, costLogged: false });
    const prompt = resumePromptLine({ sha: this.sha, atMs: this.bootAtMs, cutTool: record.openTool?.name ?? null, card: record.isBoss ? null : record.cardId });
    return { resume: true, sessionId: record.sessionId as string, prompt };
  }

  /** The resumed session's process is up. */
  launched(agentId: string): void {
    const r = this.resumed.get(agentId);
    if (r) r.launchedAtMs = this.deps.now();
  }

  /** Any hook event proves the engine reopened the session. */
  noteHookEvent(agentId: string): void {
    const r = this.resumed.get(agentId);
    if (r) r.hooked = true;
  }

  /** A resumed session that ends, or never starts, before any hook event logs engine-exit and leaves a handoff for the next wake. */
  async noteExit(agentId: string): Promise<void> {
    const r = this.resumed.get(agentId);
    if (!r) return;
    this.resumed.delete(agentId);
    if (r.hooked || this.deps.now() - (r.launchedAtMs ?? r.takenAtMs) > RESUME_EXIT_WINDOW_MS) return;
    this.deps.log(restartResumeRow({ record: r.record, ok: false, miss: 'engine-exit', sha: this.sha }));
    await this.handoff(agentId, r.record);
  }

  /** A cost-ledger row: the first one after a resumed launch that moved the counts logs restart-resume-cost once. */
  noteCostRow(row: LedgerRow): void {
    const r = this.resumed.get(row.agent_id);
    if (!r || r.costLogged || r.launchedAtMs == null || row.session_id !== r.record.sessionId || row.ts < r.launchedAtMs) return;
    const rows = this.deps.readLedger().filter((x) => (this.deps.mapId ? this.deps.mapId(x.agent_id) : x.agent_id) === row.agent_id);
    const split = firstTurnCache(rows.some((x) => x.ts === row.ts && x.session_id === row.session_id) ? rows : [...rows, row], row.session_id as string, r.launchedAtMs);
    if (!split || COUNTS.every((k) => split[k] === 0)) return;
    r.costLogged = true;
    this.deps.log({ kind: 'restart-resume-cost', agentId: row.agent_id, sessionId: row.session_id, engine: r.record.engine, cache_read: split.cache_read, cache_creation: split.cache_creation, input: split.input, output: split.output });
  }

  /** Records still untaken when the window closes: not-woken rows, a handoff each, and no later resume. */
  private expire(): void {
    this.timer = null;
    const left = [...this.records.values()];
    this.records.clear();
    for (const record of left) this.deps.log(restartResumeRow({ record, ok: false, miss: 'not-woken', sha: this.sha }));
    for (const record of left) void this.handoff(record.agentId, record);
  }

  private async handoff(agentId: string, record: RestartResumeRow): Promise<void> {
    try { await this.deps.ensureHandoff(agentId, record); } catch (e) { this.deps.log({ kind: 'restart-resume-handoff-failed', agentId, error: String(e) }); }
  }
}
