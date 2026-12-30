/**
 * Per-agent, per-engine usage ledger.
 *
 * Ingests:
 *   1. Codex session rollouts (JSONL with token_count events and turn_context/thread_settings model)
 *   2. Antigravity (agy) conversation totals (input, output, cacheRead from protobuf gen_metadata)
 *   3. Claude cost-ledger.jsonl records (snake_case cumulative samples)
 * and aggregates them into per-agent, per-engine token rows and formatted markdown tables.
 */

import { currentAgentId } from './agentRenames';
import { promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { engineFor, type EngineId } from './engineChoice';
import { readAgyTotals } from './agyUsage';
import { JsonlFollower, logRows } from './jsonlFollow';

export interface UsageRecord {
  agentId: string;
  sessionId?: string | null;
  engine: EngineId | string;
  model?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  totalTokens: number;
  usd: number | null;
}

export interface UsageLedgerRow {
  agentId: string;
  engine: EngineId | string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  totalTokens: number;
  usd: number | null;
}

export interface AgyConversationInput {
  agentId: string;
  sessionId?: string;
  totals: { input: number; output: number; cacheRead: number };
  model?: string;
}

export interface CodexRolloutInput {
  agentId: string;
  sessionId?: string;
  text: string;
  model?: string;
}

export interface UsageLedgerInputs {
  codexRollouts?: CodexRolloutInput[];
  agyConversations?: AgyConversationInput[];
  costLedgerText?: string;
  records?: UsageRecord[];
}

export interface GatherUsageOptions {
  /** Root directory of the hive containing cost-ledger.jsonl, agents/, log.jsonl. */
  hiveRoot?: string;
  /** User Codex home directory containing sessions/. Required so a test cannot fall back to the real home; production passes userUsageHomes(). */
  userCodexHome: string;
  /** Antigravity home directory containing conversations/. Required for the same reason. */
  agyHome: string;
  /** Reference timestamp for calculating the recent window. Defaults to Date.now(). */
  nowMs?: number;
  /** Number of days back to include. Defaults to 7. */
  days?: number;
  /** Totals reader for agy conversation SQLite files. Defaults to readAgyTotals from agyUsage.ts. */
  readAgyTotals?: (dbPath: string) => { input: number; output: number; cacheRead: number } | null;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function parseLines(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') out.push(v);
    } catch {
      // A torn or foreign line must not lose the rest of the file.
    }
  }
  return out;
}

/** The only rollout rows the fold below reads. An unlisted row costs a byte search, not a parse. */
const ROLLOUT_NEEDLES = ['"session_meta"', '"turn_context"', '"thread_settings_applied"', '"token_count"'];

interface RolloutFold { model: string | null; sessionId: string | null; usage: Record<string, any> | null }
const emptyRollout = (): RolloutFold => ({ model: null, sessionId: null, usage: null });

function foldRollout(f: RolloutFold, line: Record<string, any>): void {
  const p = line.payload ?? {};
  if (line.type === 'session_meta') f.sessionId = p.session_id ?? p.id ?? f.sessionId;
  else if (line.type === 'turn_context' && typeof p.model === 'string') f.model = p.model;
  else if (line.type === 'event_msg') {
    if (p.type === 'thread_settings_applied' && typeof p.thread_settings?.model === 'string') {
      f.model = p.thread_settings.model;
    } else if (p.type === 'token_count' && p.info?.total_token_usage) {
      f.usage = p.info.total_token_usage;
    }
  }
}

function rolloutRecord({ model, sessionId, usage }: RolloutFold, agentId?: string): UsageRecord | null {
  if (!usage) return null;
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cached_input_tokens);
  const cacheCreation = num(usage.cache_write_input_tokens);
  return {
    agentId: agentId ?? '',
    sessionId,
    engine: 'codex',
    model,
    input,
    output,
    cacheRead,
    cacheCreation,
    totalTokens: num(usage.total_tokens) || input + output,
    usd: null
  };
}

/** Parse a Codex JSONL rollout into a cumulative session UsageRecord. */
export function parseCodexRollout(text: string, agentId?: string): UsageRecord | null {
  const f = emptyRollout();
  for (const line of parseLines(text)) foldRollout(f, line);
  return rolloutRecord(f, agentId);
}

/** Convert agy conversation totals into a UsageRecord. */
export function ingestAgyUsage(
  agentId: string,
  totals: { input: number; output: number; cacheRead: number },
  opts?: { sessionId?: string; model?: string }
): UsageRecord {
  return {
    agentId,
    sessionId: opts?.sessionId ?? null,
    engine: engineFor('antigravity', opts?.model) ?? 'agy',
    model: opts?.model ?? null,
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheCreation: 0,
    totalTokens: totals.input + totals.output + totals.cacheRead,
    usd: null
  };
}

/** The id an agent has now, for the one a row was written with. */
type MapId = (id: string) => string;

function costRecord(l: Record<string, any>, mapId: MapId): UsageRecord | null {
  if (typeof l.agent_id !== 'string') return null;
  const input = num(l.input);
  const output = num(l.output);
  const cacheRead = num(l.cache_read);
  const cacheCreation = num(l.cache_creation);
  return {
    agentId: mapId(l.agent_id),
    sessionId: typeof l.session_id === 'string' ? l.session_id : null,
    engine: 'claude',
    model: typeof l.model === 'string' ? l.model : null,
    input,
    output,
    cacheRead,
    cacheCreation,
    totalTokens: input + output + cacheRead + cacheCreation,
    usd: typeof l.usd === 'number' ? l.usd : null
  };
}
const costKey = (r: UsageRecord): string => `${r.agentId}\0${r.sessionId ?? ''}`;

/** Parse Claude cost-ledger.jsonl text into UsageRecords. */
export function parseCostLedger(text: string, mapId: MapId = (id) => id): UsageRecord[] {
  // Lines are cumulative samples, so the last one per session wins.
  const latest = new Map<string, UsageRecord>();
  for (const l of parseLines(text)) {
    const r = costRecord(l, mapId);
    if (r) latest.set(costKey(r), r);
  }
  return [...latest.values()];
}

/** Aggregate usage records into per-agent, per-engine rows. */
export function summarizeUsageLedger(inputs: UsageLedgerInputs): UsageLedgerRow[] {
  const records: UsageRecord[] = [...(inputs.records ?? [])];
  for (const c of inputs.codexRollouts ?? []) {
    const r = parseCodexRollout(c.text, c.agentId);
    if (r) records.push({ ...r, sessionId: c.sessionId ?? r.sessionId, model: c.model ?? r.model });
  }
  for (const a of inputs.agyConversations ?? []) {
    records.push(ingestAgyUsage(a.agentId, a.totals, { sessionId: a.sessionId, model: a.model }));
  }
  if (inputs.costLedgerText) records.push(...parseCostLedger(inputs.costLedgerText));

  const rows = new Map<string, UsageLedgerRow>();
  for (const r of records) {
    const key = `${r.agentId}\0${r.engine}`;
    const row =
      rows.get(key) ??
      { agentId: r.agentId, engine: r.engine, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, totalTokens: 0, usd: null };
    row.input += r.input;
    row.output += r.output;
    row.cacheRead += r.cacheRead;
    row.cacheCreation += r.cacheCreation;
    row.totalTokens += r.totalTokens;
    if (r.usd !== null) row.usd = (row.usd ?? 0) + r.usd;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.totalTokens - a.totalTokens);
}

/** Format rows into a markdown table. */
export function usageLedgerTable(rows: readonly UsageLedgerRow[]): string {
  if (rows.length === 0) return 'No usage recorded.';
  const n = (v: number) => v.toLocaleString('en-US');
  const lines = [
    '| Agent | Engine | Input | Output | Cache Read | Cache Write | Total Tokens | Cost (USD) |',
    '|---|---|---|---|---|---|---|---|'
  ];
  for (const r of rows) {
    const cost = r.usd === null ? '-' : `$${r.usd.toFixed(2)}`;
    lines.push(
      `| ${r.agentId} | ${r.engine} | ${n(r.input)} | ${n(r.output)} | ${n(r.cacheRead)} | ${n(r.cacheCreation)} | ${n(r.totalTokens)} | ${cost} |`
    );
  }
  return lines.join('\n');
}

/** The real per-user engine homes; only the production caller should use these. */
export function userUsageHomes(): Pick<GatherUsageOptions, 'userCodexHome' | 'agyHome'> {
  return { userCodexHome: join(homedir(), '.codex'), agyHome: join(homedir(), '.gemini', 'antigravity-cli') };
}

const ROLLOUT_HEAD_BYTES = 65536;

/** One rollout file's running fold: each pass reads only what Codex appended since the last. */
class RolloutUsage {
  private fold = emptyRollout();
  private readonly follower: JsonlFollower;
  constructor(path: string) {
    this.follower = new JsonlFollower(path, ROLLOUT_NEEDLES, (text) => {
      for (const line of parseLines(text)) foldRollout(this.fold, line);
    }, () => { this.fold = emptyRollout(); });
  }
  async record(agentId: string): Promise<UsageRecord | null> {
    await this.follower.catchUp();
    return rolloutRecord(this.fold, agentId);
  }
}

/** The newest cumulative sample per session of one cost ledger. */
class CostSamples {
  private latest = new Map<string, { ts: number; record: UsageRecord }>();
  private readonly follower: JsonlFollower;
  constructor(path: string, mapId: MapId) {
    this.follower = new JsonlFollower(path, ['"agent_id"'], (text) => {
      for (const line of parseLines(text)) {
        const record = costRecord(line, mapId);
        const ts = num(line.ts);
        if (record && ts >= (this.latest.get(costKey(record))?.ts ?? 0)) this.latest.set(costKey(record), { ts, record });
      }
    }, () => this.latest.clear());
  }
  async since(cutoff: number): Promise<UsageRecord[]> {
    await this.follower.catchUp();
    return [...this.latest.values()].filter((s) => s.ts >= cutoff).map((s) => s.record);
  }
}

/** What earlier passes already read, kept for the life of the process and dropped once a rollout leaves the window. */
const rollouts = new Map<string, RolloutUsage>();
const costSamples = new Map<string, CostSamples>();
/** Which hive agent a user-home rollout belongs to; null for none. Its session_meta line never changes. */
const rolloutAgents = new Map<string, string | null>();

/** The agent named by the workspace in a rollout's first lines, from the head alone: most rollouts in the user's own home belong to no hive agent. */
async function rolloutAgent(file: string): Promise<string | null> {
  const known = rolloutAgents.get(file);
  if (known !== undefined) return known;
  const fh = await fsp.open(file, 'r').catch(() => null);
  if (!fh) return null;
  const buf = Buffer.alloc(ROLLOUT_HEAD_BYTES);
  const { bytesRead } = await fh.read(buf, 0, ROLLOUT_HEAD_BYTES, 0).catch(() => ({ bytesRead: 0 }));
  await fh.close();
  const head = buf.subarray(0, bytesRead).toString('utf8');
  const meta = parseLines(head.slice(0, head.lastIndexOf('\n') + 1)).find((l) => l.type === 'session_meta');
  const cwd = meta?.payload?.cwd;
  const agent = typeof cwd === 'string' ? /[\\/]agents[\\/]([^\\/]+)/.exec(cwd)?.[1] ?? null : null;
  // A file still being started may not hold its first line yet, so only a settled answer is kept.
  if (meta || bytesRead === ROLLOUT_HEAD_BYTES) rolloutAgents.set(file, agent);
  return agent;
}

function kept<T>(map: Map<string, T>, key: string, make: () => T): T {
  let v = map.get(key);
  if (v === undefined) { v = make(); map.set(key, v); }
  return v;
}

/**
 * Gather real usage files (Claude cost-ledger.jsonl, Codex session rollouts, and Antigravity SQLite dbs)
 * for the last N days (default 7), aggregating into per-agent, per-engine UsageLedgerRow entries.
 * The first pass in a process reads every file in the window, in chunks; later ones read only what was appended.
 */
export async function gatherUsageLedger(opts: GatherUsageOptions): Promise<UsageLedgerRow[]> {
  if (!opts?.userCodexHome || !opts?.agyHome) throw new TypeError('gatherUsageLedger needs userCodexHome and agyHome');
  const nowMs = opts.nowMs ?? Date.now();
  const cutoff = nowMs - (opts.days ?? 7) * 86_400_000;
  const hiveRoot = opts.hiveRoot;
  const { agyHome, userCodexHome } = opts;
  const readTotals = opts.readAgyTotals ?? readAgyTotals;

  const inWindow = async (p: string) => {
    const st = await fsp.stat(p).catch(() => null);
    return st !== null && st.mtimeMs >= cutoff;
  };
  const records: UsageRecord[] = [];
  const addRollout = async (file: string, agentId: string) => {
    const r = await kept(rollouts, file, () => new RolloutUsage(file)).record(agentId);
    if (r) records.push(r);
  };
  /** The rollouts under dir touched inside the window; what was kept for the others is dropped. */
  const recentRollouts = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const file of await listRollouts(dir)) {
      if (await inWindow(file)) out.push(file);
      else { rollouts.delete(file); rolloutAgents.delete(file); }
    }
    return out;
  };

  if (hiveRoot) {
    for (const id of await fsp.readdir(join(hiveRoot, 'agents')).catch(() => [] as string[])) {
      for (const file of await recentRollouts(join(hiveRoot, 'agents', id, '.codex', 'sessions'))) await addRollout(file, id);
    }
  }

  // The user's own Codex home holds rollouts for agents run with the default home;
  // the session cwd names the agent's workspace.
  for (const file of await recentRollouts(join(userCodexHome, 'sessions'))) {
    const agentId = hiveRoot ? await rolloutAgent(file) : null;
    if (agentId) await addRollout(file, currentAgentId(hiveRoot, agentId));
  }

  if (hiveRoot) {
    // agy conversations carry no agent name; log.jsonl session events map them.
    const dbs = new Set(await fsp.readdir(join(agyHome, 'conversations')).catch(() => [] as string[]));
    const agentBySession = new Map<string, string>();
    for (const l of await logRows(hiveRoot).rowsAsync('session')) {
      if (typeof l.agentId === 'string' && typeof l.sessionId === 'string') agentBySession.set(l.sessionId, l.agentId);
    }
    for (const [sessionId, agentId] of agentBySession) {
      if (!dbs.has(`${sessionId}.db`)) continue;
      const db = join(agyHome, 'conversations', `${sessionId}.db`);
      if (!(await inWindow(db))) continue;
      const totals = readTotals(db);
      if (totals) records.push(ingestAgyUsage(currentAgentId(hiveRoot, agentId), totals, { sessionId }));
    }
    const ledger = join(hiveRoot, 'cost-ledger.jsonl');
    records.push(...await kept(costSamples, ledger, () => new CostSamples(ledger, (id) => currentAgentId(hiveRoot, id))).since(cutoff));
  }
  return summarizeUsageLedger({ records });
}

async function listRollouts(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listRollouts(p)));
    else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

export const gatherWeeklyUsageLedger = gatherUsageLedger;
export const gather7DayUsage = gatherUsageLedger;
