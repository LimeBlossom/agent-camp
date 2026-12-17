/**
 * Card 2401: Camp escalates a stuck worker to the Boss once repeated todo nudges change nothing.
 *
 * Every todo nudge Camp types is counted per worker against the worker's open card set. The
 * STUCK_NUDGE_LIMIT-th nudge for an unchanged set sends the Boss one request and holds further
 * nudges for that set until it changes or the Boss acts (mails the worker, or patches one of its cards).
 */
import { agentStamp } from './agentTime';
import type { NudgeCard } from './todoNudge';

export const STUCK_NUDGE_LIMIT = 3;
/** The worker's last reply is clipped to this many characters in the Boss request. */
export const STUCK_REPLY_CHARS = 400;

/**
 * The set a worker is stuck on: ids, statuses and answered-question counts. Notes and updatedAt are
 * not progress: harness "related X -> doing" notes and a worker's own notesAppend would reset the count forever.
 */
export function stuckSetKey(cards: readonly NudgeCard[]): string {
  return cards
    .map((c) => `${String(c.id)}:${String(c.status)}:${Array.isArray(c.humanQA) ? c.humanQA.length : 0}`)
    .sort()
    .join('|');
}

interface StuckRecord {
  key: string;
  cards: string[];
  /** When each nudge for this set was typed. */
  times: number[];
  /** Set once the Boss has been asked; the set's nudges are held from then on. */
  escalatedAt?: number;
}

export interface StuckEscalationDeps {
  send(msg: { to: 'boss'; act: 'request'; bossKind: 'worker-stuck'; subject: string; body: string }): unknown;
  log(row: Record<string, unknown>): void;
  name(agentId: string): string;
  now?: () => number;
  store?: { read(): unknown; write(state: unknown): void };
}

function isStuckRecord(v: unknown): v is StuckRecord {
  const r = v as StuckRecord;
  return !!r && typeof r === 'object' && typeof r.key === 'string' && Array.isArray(r.cards) && Array.isArray(r.times);
}

function clip(text: string): string {
  return text.length > STUCK_REPLY_CHARS ? `${text.slice(0, STUCK_REPLY_CHARS)}...` : text;
}

export class StuckEscalator {
  private readonly records = new Map<string, StuckRecord>();
  private readonly replies = new Map<string, string>();

  constructor(private readonly deps: StuckEscalationDeps) {
    let raw: unknown;
    try { raw = deps.store?.read(); } catch { raw = undefined; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [agentId, rec] of Object.entries(raw as Record<string, unknown>)) {
      if (isStuckRecord(rec)) this.records.set(agentId, rec);
    }
  }

  /** True while the Boss has been asked about exactly this set and has not acted. */
  holds(agentId: string, cards: readonly NudgeCard[]): boolean {
    const rec = this.records.get(agentId);
    return !!rec && rec.escalatedAt !== undefined && rec.key === stuckSetKey(cards);
  }

  /** The worker's last turn-end text, quoted in the request. */
  replied(agentId: string, text: string): void {
    if (text) this.replies.set(agentId, text);
  }

  bossActed(agentId: string): void {
    if (this.records.delete(agentId)) this.save();
  }

  /** Direct Boss mail to a held worker lifts its hold; harness, peer and broadcast mail do not. */
  routed(msg: { from?: string; to?: string }, targets: readonly string[], godId: string): void {
    if (msg.from !== godId || msg.to === 'broadcast') return;
    for (const target of targets) {
      if (this.records.get(target)?.escalatedAt !== undefined) this.bossActed(target);
    }
  }

  /** A patch by anyone but the held worker on one of its held cards lifts the hold. */
  cardPatched(sender: string, cardId: string): void {
    for (const [agentId, rec] of [...this.records]) {
      if (agentId !== sender && rec.escalatedAt !== undefined && rec.cards.includes(cardId)) this.bossActed(agentId);
    }
  }

  /** Count one typed todo nudge; the limit-th for an unchanged set asks the Boss. */
  nudged(agentId: string, cards: readonly NudgeCard[]): void {
    const now = (this.deps.now ?? Date.now)();
    const key = stuckSetKey(cards);
    const old = this.records.get(agentId);
    if (old?.key === key && old.escalatedAt !== undefined) return;
    const rec: StuckRecord = old?.key === key ? old : { key, cards: cards.map((c) => String(c.id)), times: [] };
    rec.times.push(now);
    this.records.set(agentId, rec);
    if (rec.times.length >= STUCK_NUDGE_LIMIT) {
      rec.escalatedAt = now;
      this.escalate(agentId, cards, rec);
    }
    this.save();
  }

  private escalate(agentId: string, cards: readonly NudgeCard[], rec: StuckRecord): void {
    const name = this.deps.name(agentId);
    const reply = this.replies.get(agentId);
    const list = cards.map((c) => `${String(c.id)} (${String(c.status)})`).join(', ');
    const body = [
      `${name} (${agentId}) was nudged ${rec.times.length} times for the same cards and nothing changed: ${list}.`,
      `Nudges: ${rec.times.map((t) => agentStamp(t)).join(', ')}.`,
      `Its last reply: ${reply ? `"${clip(reply)}"` : 'none recorded'}.`,
      `Camp holds further nudges for these cards until the set changes, you message ${name}, or you patch one of the cards.`
    ].join(' ');
    this.deps.send({ to: 'boss', act: 'request', bossKind: 'worker-stuck', subject: `${name} is stuck`, body });
    this.deps.log({ kind: 'stuck-escalation', agentId, cards: rec.cards, nudges: rec.times.length });
  }

  private save(): void {
    try { this.deps.store?.write(Object.fromEntries(this.records)); } catch { /* best effort: the hold still works in memory */ }
  }
}

/** The stall ladder's pending work with a held worker's cards dropped; mail still gets its nudge. */
export function ladderPendingAfterHold<P extends { taskIds: string[]; messageIds: string[] }>(pending: P | null, held: boolean): P | null {
  if (!pending || !held) return pending;
  return pending.messageIds.length ? { ...pending, taskIds: [] } : null;
}
