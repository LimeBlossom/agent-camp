/**
 * Card 2401: Camp escalates a stuck worker to the Boss once repeated todo nudges change nothing.
 *
 * Every todo nudge Camp types is counted per worker against the worker's open card set. The
 * STUCK_NUDGE_LIMIT-th nudge for an unchanged set sends the Boss one request and holds further
 * nudges for that set until it changes or the Boss acts (mails the worker, or patches one of its cards).
 */
import { agentStamp } from './agentTime';
import { tasksOf } from '../shared/dormantWake';
import { quietHoldParkPatch } from './stallLadder';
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
  /** Doing cards the escalation parked, with the park's `at` stamp so a lift clears only that park. */
  parked?: Array<{ id: string; at: string }>;
}

export interface StuckEscalationDeps {
  send(msg: { to: 'boss'; act: 'request'; bossKind: 'worker-stuck'; subject: string; body: string }): unknown;
  log(row: Record<string, unknown>): void;
  name(agentId: string): string;
  now?: () => number;
  /** Card 631: parks a held doing card (bossTriage, waitingOn boss) like the card 655 quiet-hold path. */
  patchTask?(id: string, patch: Record<string, unknown>): void;
  /** The `at` stamp of the card's current bossTriage, if any. */
  cardTriageAt?(id: string): string | undefined;
  /** The card's current status and assignee, so a park outlived by its card's move can be cleared. */
  cardState?(id: string): { status?: string; assignee?: string } | undefined;
  store?: { read(): unknown; write(state: unknown): void };
}

/** The park's reads and writes against the live task ledger. */
export function ledgerParkDeps(hive: { tasks(): unknown; patchTask(id: string, patch: never): unknown }): Pick<StuckEscalationDeps, 'patchTask' | 'cardTriageAt' | 'cardState'> {
  const find = (id: string): { status?: string; assignee?: string; bossTriage?: { at?: string } } | undefined =>
    tasksOf(hive.tasks()).find((t) => String(t?.id) === id) as ReturnType<typeof find>;
  return {
    patchTask: (id, patch) => { hive.patchTask(id, patch as never); },
    cardTriageAt: (id) => find(id)?.bossTriage?.at,
    cardState: find
  };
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
    if (rec) this.dropMovedParks(agentId, rec);
    return !!rec && rec.escalatedAt !== undefined && rec.key === stuckSetKey(cards);
  }

  /** Beat-level sweep: drops moved parks for every record, so a worker with no work left or gone still frees a released card. */
  sweepMoved(): void {
    for (const [agentId, rec] of this.records) this.dropMovedParks(agentId, rec);
  }

  /** The worker's last turn-end text, quoted in the request. */
  replied(agentId: string, text: string): void {
    if (text) this.replies.set(agentId, text);
  }

  bossActed(agentId: string): void {
    const rec = this.records.get(agentId);
    if (!rec) return;
    this.records.delete(agentId);
    this.unpark(rec);
    this.save();
  }

  /** Direct Boss mail to a held worker lifts its hold; harness, peer and broadcast mail do not. */
  routed(msg: { from?: string; to?: string }, targets: readonly string[], godId: string): void {
    if (msg.from !== godId || msg.to === 'broadcast') return;
    for (const target of targets) {
      const rec = this.records.get(target);
      if (rec && (rec.escalatedAt !== undefined || rec.parked?.length)) this.bossActed(target);
    }
  }

  /** A patch by anyone but the held worker on one of its held cards lifts the hold. */
  cardPatched(sender: string, cardId: string): void {
    for (const [agentId, rec] of [...this.records]) {
      const held = (rec.escalatedAt !== undefined && rec.cards.includes(cardId)) || rec.parked?.some((p) => p.id === cardId);
      if (agentId !== sender && held) this.bossActed(agentId);
      else if (agentId === sender) this.dropMovedParks(agentId, rec);
    }
  }

  /** A parked card that left doing or changed hands (late finish, release) loses its park; the hold stays.
   *  A park someone else lifted or replaced is forgotten, so a later escalation can park the card again. */
  private dropMovedParks(agentId: string, rec: StuckRecord): void {
    if (!rec.parked?.length) return;
    const kept: NonNullable<StuckRecord['parked']> = [];
    for (const p of rec.parked) {
      const s = this.deps.cardState?.(p.id);
      if (this.deps.cardTriageAt && this.deps.cardTriageAt(p.id) !== p.at) continue;
      if (s && (s.status !== 'doing' || (s.assignee !== undefined && s.assignee !== agentId))) this.unpark({ ...rec, parked: [p] });
      else kept.push(p);
    }
    if (kept.length === rec.parked.length) return;
    rec.parked = kept;
    this.save();
  }

  /** Count one typed todo nudge; the limit-th for an unchanged set asks the Boss. */
  nudged(agentId: string, cards: readonly NudgeCard[]): void {
    const now = (this.deps.now ?? Date.now)();
    const key = stuckSetKey(cards);
    const old = this.records.get(agentId);
    if (old?.key === key && old.escalatedAt !== undefined) return;
    // A new set resets the count, not the parks: only a Boss action or the card moving may clear one.
    if (old) this.dropMovedParks(agentId, old);
    const rec: StuckRecord = old?.key === key ? old : { key, cards: cards.map((c) => String(c.id)), times: [], parked: old?.parked };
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
    this.park(agentId, cards, rec);
  }

  /** Park each doing card with the card 655 park; a failed patch leaves the Boss request as the record. */
  private park(agentId: string, cards: readonly NudgeCard[], rec: StuckRecord): void {
    if (!this.deps.patchTask) return;
    const now = (this.deps.now ?? Date.now)();
    const name = this.deps.name(agentId);
    const heldMs = now - (rec.times[0] ?? now);
    for (const c of cards) {
      if (String(c.status) !== 'doing') continue;
      if (rec.parked?.some((p) => p.id === String(c.id))) continue;
      try {
        if (this.deps.cardTriageAt?.(String(c.id)) !== undefined) continue; // a review or merge hold stays the card's own
        const patch = quietHoldParkPatch(name, heldMs, now, `${rec.times.length} nudges`);
        this.deps.patchTask(String(c.id), patch);
        (rec.parked ??= []).push({ id: String(c.id), at: (patch.bossTriage as { at: string }).at });
      } catch { /* side work: the Boss request already names the card */ }
    }
  }

  /** Lifting the hold clears the parks this escalation wrote, and only those. */
  private unpark(rec: StuckRecord): void {
    for (const p of rec.parked ?? []) {
      try {
        if (this.deps.cardTriageAt?.(p.id) === p.at) this.deps.patchTask?.(p.id, { bossTriage: undefined });
      } catch { /* side work */ }
    }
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
