/**
 * Card 5368: which done cards leave hive/tasks.json for hive/tasks-archive.jsonl, and the one count rule
 * every reader that combines both files goes through. Pure: no fs, no Camp state.
 * Design: hive/research/task-20261212070727-5368/design.md.
 */
import { createHash } from 'node:crypto';
import { resultsFeed } from './resultsFeed';
import { hasOpenAsk } from './taskLedger';
import { hasPendingVaultPass } from './vaultPass';

export const DEFAULT_RECENT_DONE_HOURS = 24;
const HOUR_MS = 3_600_000;

type Card = Record<string, unknown>;
const isCard = (v: unknown): v is Card => !!v && typeof v === 'object' && !Array.isArray(v);
const ms = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN);

/** The time a done card's window counts from: max(doneAt ?? updatedAt ?? createdAt, restoredAt). NaN when it has none. */
export function cardClock(card: Card): number {
  const base = ms(card.doneAt ?? card.updatedAt ?? card.createdAt);
  const restored = ms(card.restoredAt);
  if (Number.isNaN(restored)) return base;
  if (Number.isNaN(base)) return restored;
  return Math.max(base, restored);
}

export interface PinCounts {
  dependsOn: number; reviewOf: number; supersededBy: number; waitingOn: number;
  unseenResult: number; openAsk: number; merge: number; vaultPass: number;
}
export type PinReason = keyof PinCounts;

/** The ids an open card holds live, by reason. related does not pin (design: Decisions). */
export function pinRefs(card: Card): Array<[PinReason, string]> {
  const out: Array<[PinReason, string]> = [];
  if (Array.isArray(card.dependsOn)) for (const d of card.dependsOn) if (typeof d === 'string') out.push(['dependsOn', d]);
  const rev = card.reviewOf;
  if (isCard(rev) && typeof rev.card === 'string') out.push(['reviewOf', rev.card]);
  if (typeof card.supersededBy === 'string') out.push(['supersededBy', card.supersededBy]);
  const w = card.waitingOn;
  if (isCard(w) && w.kind === 'card' && typeof w.id === 'string') out.push(['waitingOn', w.id]);
  return out;
}

/** A pin the done card holds on itself: an unseen result, an open ask, an unsettled merge. */
function selfPin(card: Card): PinReason | null {
  if (resultsFeed([card]).some((r) => !r.seen)) return 'unseenResult';
  if (hasOpenAsk(card)) return 'openAsk';
  if ((typeof card.closeHeld === 'string' && card.closeHeld) || card.approveAction) return 'merge';
  if (hasPendingVaultPass(card)) return 'vaultPass';
  return null;
}

export function planArchiveSweep(tasks: readonly unknown[], o: { now: number; recentDoneHours?: number }): { move: string[]; pinned: PinCounts } {
  const pinned: PinCounts = { dependsOn: 0, reviewOf: 0, supersededBy: 0, waitingOn: 0, unseenResult: 0, openAsk: 0, merge: 0, vaultPass: 0 };
  const cutoff = o.now - (o.recentDoneHours ?? DEFAULT_RECENT_DONE_HOURS) * HOUR_MS;
  const byOpen = new Map<string, PinReason>();
  for (const c of tasks) {
    if (!isCard(c) || c.status === 'done') continue;
    for (const [reason, id] of pinRefs(c)) if (!byOpen.has(id)) byOpen.set(id, reason);
  }
  const move: string[] = [];
  for (const c of tasks) {
    if (!isCard(c) || c.status !== 'done' || typeof c.id !== 'string') continue;
    const clock = cardClock(c);
    if (Number.isNaN(clock) || clock > cutoff) continue;
    const reason = byOpen.get(c.id) ?? selfPin(c);
    if (reason) { pinned[reason]++; continue; }
    move.push(c.id);
  }
  return { move, pinned };
}

/** The one count rule: every live card, then archived cards whose id is not live (the last copy per id wins). */
export function mergeLiveAndArchive(live: readonly unknown[], archived: Iterable<unknown>): Card[] {
  const out: Card[] = [];
  const liveIds = new Set<string>();
  for (const c of live) {
    if (!isCard(c)) continue;
    out.push(c);
    if (typeof c.id === 'string') liveIds.add(c.id);
  }
  const list = [...archived];
  const rest = new Map<string, Card>();
  for (const c of list) {
    if (!isCard(c) || typeof c.id !== 'string' || liveIds.has(c.id)) continue;
    rest.delete(c.id);
    rest.set(c.id, c);
  }
  // Order archive-only ids by their first appearance, the newest copy's content.
  const first: string[] = [];
  const seen = new Set<string>();
  for (const c of list) if (isCard(c) && typeof c.id === 'string' && rest.has(c.id) && !seen.has(c.id)) { seen.add(c.id); first.push(c.id); }
  for (const id of first) out.push(rest.get(id) as Card);
  return out;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!isCard(v)) return v;
  const out: Card = {};
  for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canonical(v[k]);
  return out;
}

/** sha256 hex of the card's key-sorted JSON. */
export function canonicalHash(card: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(card)) ?? 'undefined').digest('hex');
}
