// Card 3530: the friction ledger. Every refusal the harness already logs (and so already sent the agent) also
// appends one row to <hive>/friction.jsonl, written only by the harness; a worker or reviewer adds friction the
// harness cannot see with report_friction. When one normalized reason recurs, the Boss gets ONE digest line, and
// no repeat until the reason has gone quiet or the Boss marked it handled with a card id. Records and surfaces only:
// no gate changes, no new mail to workers.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DISPATCHER_TOOL_REFUSAL } from '../shared/bossLane';
import { join } from 'node:path';
import type { HiveManager } from './hive';

export const FRICTION_FILE = 'friction.jsonl';
export const FRICTION_STATE_FILE = 'friction-state.json';
/** The outbox act report_friction queues for the harness. */
export const FRICTION_ACT = 'friction';
/** The outbox act the Boss's friction_handled tool queues for the harness. */
export const FRICTION_HANDLED_ACT = 'friction-handled';
/** The outbox act the camp MCP server queues when its tool gate refuses a Pichu call. */
export const TOOL_GATE_ACT = 'tool-gate-refused';
/** Rows of one reason inside the window that earn a digest. */
export const FRICTION_DIGEST_COUNT = 5;
/** Distinct agents on one reason inside the window that earn a digest (the lower bar: many agents hit it). */
export const FRICTION_DIGEST_AGENTS = 3;
export const FRICTION_WINDOW_MS = 2 * 60 * 60 * 1000;
/** A digested reason digests again only after this long with no row. */
export const FRICTION_QUIET_MS = 6 * 60 * 60 * 1000;
/** Recent rows kept per reason (enough for the threshold and the digest samples). */
const RECENT_MAX = 50;
const REASON_MAX = 300;

/** One pattern, one reason: card ids, snip ids, SHAs and every number stripped; words kept. */
export function normalizeFrictionReason(text: unknown): string {
  return String(text ?? '')
    .replace(/\b(?:task|snip)-\d[A-Za-z0-9-]*/g, '<card>')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, '<sha>')
    .replace(/\d+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REASON_MAX);
}

export interface FrictionInput {
  agentId: string;
  card?: string | null;
  kind: string;
  reason: string;
  source: 'harness' | 'agent' | string;
  ts?: number;
  expected?: string;
}

interface ReasonState {
  recent: { ts: number; agentId: string; card: string | null; kind?: string }[];
  lastTs?: number;
  digestedAt?: number;
  handled?: string;
}
interface FrictionState { reasons: Record<string, ReasonState> }

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The friction row an appendLog event stands for, or null when it is not a refusal. One log row per refusal,
 *  so each refusal is counted once. */
export function frictionFromLog(e: Record<string, unknown>): Omit<FrictionInput, 'source'> | null {
  const kind = str(e.kind);
  if (!kind) return null;
  const pick = (agent: unknown, card: unknown, reason: unknown) => {
    const agentId = str(agent);
    const why = str(reason);
    return agentId && why ? { agentId, card: str(card), kind, reason: why } : null;
  };
  if (kind === 'task-patch') return e.ok === false ? pick(e.from, e.id, e.reason ?? 'task patch refused') : null;
  if (kind.startsWith('done-refused')) return pick(e.from, e.id, e.reason ?? kind);
  if (kind === 'review-report') return e.ok === false ? pick(e.from, e.id ?? e.reviewCard, e.reason) : null;
  if (kind === 'rework-ignored') return pick(e.from, e.id, e.reason);
  // routing:true is routeSdkAgentSpawn's audit row: the agent is routed to the SDK scheduler, not refused.
  if (kind === 'spawn-refused') return e.routing === true ? null : pick(e.agentId, e.card, e.reason);
  if (kind === 'card-clone-failed') return pick(e.agentId, e.card, e.error ?? e.reason);
  if (kind === 'guard-deny') return pick(e.agentId, e.card, e.reason);
  if (kind === 'tool-gate-refused') return pick(e.from, null, e.reason);
  if (kind === 'work-mail-refused') return pick(e.from, e.cardId, `work mail${str(e.act) ? ` ${str(e.act)}` : ''} to a card worker refused`);
  return null;
}

/** The MCP server process has no hive handle: it leaves the refusal in its own outbox for the router to log. */
export function queueToolGateRefusal(hiveRoot: string, agentId: string, tool: string): void {
  if (!hiveRoot || !agentId) return;
  try {
    const outbox = join(hiveRoot, 'agents', agentId, 'outbox');
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, `tool-gate-${Date.now()}-${randomUUID()}.json`), JSON.stringify({ to: 'harness', act: TOOL_GATE_ACT, subject: `tool gate ${tool}`, body: { tool } }));
  } catch { /* the agent already has the refusal text */ }
}

/** The router's side of a gate refusal: one log row, which frictionFromLog turns into one ledger row. */
export function applyToolGateRefusal(this: HiveManager, sender: string, body: unknown): void {
  const tool = str((body as { tool?: unknown } | null)?.tool);
  if (!tool) return;
  this.appendLog({ kind: 'tool-gate-refused', from: sender, tool, reason: DISPATCHER_TOOL_REFUSAL(tool) });
}

function statePath(hive: HiveManager): string { return join(hive.root() ?? '', FRICTION_STATE_FILE); }

function readState(hive: HiveManager): FrictionState {
  try {
    const p = statePath(hive);
    if (!existsSync(p)) return { reasons: {} };
    const s = JSON.parse(readFileSync(p, 'utf8')) as FrictionState;
    return s && typeof s.reasons === 'object' && s.reasons ? s : { reasons: {} };
  } catch { return { reasons: {} }; }
}

/** Append one row (synchronously, so a reader right after sees it) and digest its reason once if it recurs. */
export function recordFriction(this: HiveManager, input: FrictionInput): void {
  const root = this.root();
  if (!root) return;
  const reason = normalizeFrictionReason(input.reason);
  if (!reason || !str(input.agentId)) return;
  const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now();
  const card = str(input.card);
  const row = { ts, agentId: input.agentId, card, kind: input.kind, reason, source: input.source, ...(str(input.expected) ? { expected: str(input.expected) } : {}) };
  try { appendFileSync(join(root, FRICTION_FILE), JSON.stringify(row) + '\n'); } catch { return; }

  const state = readState(this);
  const st: ReasonState = state.reasons[reason] ?? { recent: [] };
  if (st.digestedAt !== undefined && st.lastTs !== undefined && ts - st.lastTs > FRICTION_QUIET_MS) delete st.digestedAt;
  st.lastTs = ts;
  st.recent = [...(st.recent ?? []).filter((x) => ts - x.ts <= FRICTION_WINDOW_MS), { ts, agentId: input.agentId, card, kind: input.kind }].slice(-RECENT_MAX);
  state.reasons[reason] = st;
  // A reason quiet past FRICTION_QUIET_MS can digest afresh anyway, so its state is dead weight; a handled one stays.
  for (const [key, other] of Object.entries(state.reasons)) {
    if (key !== reason && !other.handled && (other.lastTs === undefined || ts - other.lastTs > FRICTION_QUIET_MS)) delete state.reasons[key];
  }
  const agents = [...new Set(st.recent.map((x) => x.agentId))];
  const due = !st.handled && st.digestedAt === undefined && (st.recent.length >= FRICTION_DIGEST_COUNT || agents.length >= FRICTION_DIGEST_AGENTS);
  if (due) st.digestedAt = ts;
  try { this.atomicWriteJson(statePath(this), state); } catch { /* best-effort: worst case one repeat digest */ }
  if (!due) return;
  const cards = [...new Set(st.recent.map((x) => x.card).filter((c): c is string => !!c))].slice(0, 5);
  const kinds = [...new Set(st.recent.map((x) => x.kind ?? input.kind))].join(', ');
  this.routeMessage(this.normalize({
    to: this.registry().godId ?? 'god',
    act: 'inform',
    bossKind: 'friction-digest',
    digest: true,
    subject: `Friction: ${reason.slice(0, 80)}`,
    body: `Recurring friction (${kinds}, ${input.source}): "${reason}". ${st.recent.length} rows in ${Math.round(FRICTION_WINDOW_MS / 60000)} min from ${agents.length} agent(s): ${agents.join(', ')}. Sample cards: ${cards.join(', ') || 'none'}. Ledger: ${FRICTION_FILE}. File a card or an ASK ME if it needs one, then friction_handled({ reason, card }) so it does not digest again; otherwise it digests again only after ${Math.round(FRICTION_QUIET_MS / 3600000)} h quiet and a fresh burst.`
  }, 'harness'));
}

/** Boss: this reason is owned by a card; keep recording it, never digest it again. */
export function markFrictionHandled(this: HiveManager, reasonText: string, cardId: string): { ok: boolean; reason?: string; error?: string } {
  if (!this.root()) return { ok: false, error: 'no hive root' };
  const reason = normalizeFrictionReason(reasonText);
  const card = str(cardId);
  if (!reason || !card) return { ok: false, error: 'friction_handled needs a reason and a card id' };
  const state = readState(this);
  state.reasons[reason] = { ...(state.reasons[reason] ?? { recent: [] }), handled: card };
  this.atomicWriteJson(statePath(this), state);
  this.appendLog({ kind: 'friction-handled', reason, card });
  return { ok: true, reason };
}

/** The router's side of report_friction: an agent-sourced row, never Boss mail. */
export function applyFrictionMessage(this: HiveManager, sender: string, body: unknown): void {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const what = str(b.what);
  if (!what) { this.appendLog({ kind: 'friction-report-refused', from: sender, reason: 'empty what' }); return; }
  this.recordFriction({ agentId: sender, card: str(b.card), kind: 'report', reason: what, source: 'agent', ...(str(b.expected) ? { expected: str(b.expected)! } : {}) });
}

/** The router's side of friction_handled: Boss only. */
export function applyFrictionHandledMessage(this: HiveManager, sender: string, body: unknown): void {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (sender !== (this.registry().godId ?? 'god')) { this.appendLog({ kind: 'friction-handled-refused', from: sender, reason: 'Boss only' }); return; }
  const r = this.markFrictionHandled(String(b.reason ?? ''), String(b.card ?? ''));
  if (!r.ok) this.appendLog({ kind: 'friction-handled-refused', from: sender, reason: r.error });
}

/** The Boss's camp tool: mark a digested reason handled by a card. */
export const FRICTION_HANDLED_TOOL = {
  name: 'friction_handled',
  description: 'Boss only: mark a friction digest reason handled by a card, so the ledger keeps recording it but never digests it again.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      reason: { type: 'string', description: 'The reason as the digest named it (ids and numbers are ignored)' },
      card: { type: 'string', description: 'The card that owns the fix, or the ASK ME card' }
    },
    required: ['reason', 'card']
  }
};

/** Validate a friction_handled call; the payload is the outbox message the router applies. */
export function frictionHandledRequest(agentId: string, godId: unknown, args: Record<string, unknown>): { payload?: Record<string, unknown>; error?: string } {
  if (agentId !== godId) return { error: 'friction_handled is for the Boss' };
  const reason = str(args.reason);
  const card = str(args.card);
  if (!reason || !card) return { error: 'friction_handled needs reason and card' };
  return { payload: { to: 'harness', act: FRICTION_HANDLED_ACT, body: { reason, card } } };
}
