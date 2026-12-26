/** The order agents' queued Unity requests are offered a slot: any past the longest wait, then those whose card
 *  blocks merges, then the rest; oldest first within each. */
import { join } from 'node:path';
import { dependedOnIds } from '../shared/reviewWait';
import { disk } from './unityBrokerOs';

/** Long enough that a normal backlog of a few hours does not put every ordinary request ahead of a merge blocker. */
export const UNITY_LONGEST_WAIT_MINUTES_DEFAULT = 360;
const MS_PER_MIN = 60_000;

export interface QueuedRequest { id: string; file: string; at: number; cardId?: string }
/** `jumped` counts the older requests this one is offered a slot before. */
export interface QueueJump { cardId: string; reason: string; jumped: number }
export type OrderedRequest = QueuedRequest & { jump?: QueueJump };

type Card = Record<string, unknown>;

/** Every request file waiting in the agents' queues, in no particular order. */
export function queuedRequests(agentsDir: string, ids: readonly string[], cardIdOf: (file: string) => string | undefined): QueuedRequest[] {
  const out: QueuedRequest[] = [];
  for (const id of ids) {
    const queue = join(agentsDir, id, 'unity-requests');
    let files: string[] = [];
    try { files = disk.readdirSync(queue).filter((f) => f.endsWith('.json')); } catch { continue; }
    for (const f of files) {
      const file = join(queue, f);
      let at = Number.POSITIVE_INFINITY;
      try { at = disk.statSync(file).mtimeMs; } catch { /* vanished: handle() reports it */ }
      out.push({ id, file, at, cardId: cardIdOf(file) });
    }
  }
  return out;
}

/** The agent works on this card, or holds it through its own restart park. A request may name any card, so without
 *  this a worker could borrow another card's place. */
function heldBy(card: Card, agentId: string): boolean {
  if (card.assignee) return card.assignee === agentId;
  return card.releasedBy === agentId && (card.workerWait as { kind?: unknown } | undefined)?.kind === 'restart';
}

/** Why merges wait on this card, or null. Camp or the Boss writes every field read here; no worker patch can. */
export function mergeBlockReason(card: Card, depended: ReadonlySet<string>): string | null {
  if (card.status === 'done' || card.status === 'closed') return null;
  if (card.blocksMergesOf) return `its card is marked as blocking ${String(card.blocksMergesOf)} merges`;
  if (card.redBaseline) return 'its card fixes a red merge baseline';
  if (Array.isArray(card.knownRedTests) && card.knownRedTests.length) return 'its card fixes red tests that decline merges';
  return depended.has(String(card.id)) ? 'open cards depend on its card' : null;
}

function blockReasons(queued: readonly QueuedRequest[], readLedger: () => readonly unknown[] | null): Map<QueuedRequest, string> {
  const out = new Map<QueuedRequest, string>();
  if (!queued.some((q) => q.cardId)) return out;
  let ledger: Card[];
  try { ledger = (readLedger() ?? []).filter((c): c is Card => !!c && typeof c === 'object'); } catch { return out; }
  const depended = dependedOnIds(ledger);
  const cards = new Map<unknown, Card>(ledger.map((c) => [c.id, c]));
  for (const q of queued) {
    const card = q.cardId ? cards.get(q.cardId) : undefined;
    const reason = card && heldBy(card, q.id) ? mergeBlockReason(card, depended) : null;
    if (reason) out.set(q, reason);
  }
  return out;
}

/** The configured longest wait in minutes; anything but a number of 0 or more takes the default. */
export function longestWaitMinutes(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : UNITY_LONGEST_WAIT_MINUTES_DEFAULT;
}

export function orderUnityQueue(queued: readonly QueuedRequest[], readLedger: () => readonly unknown[] | null, nowMs: number, longestWait: unknown): OrderedRequest[] {
  const oldest = [...queued].sort((a, b) => a.at - b.at || a.file.localeCompare(b.file));
  const reasons = blockReasons(oldest, readLedger);
  if (!reasons.size) return oldest;
  const overdueAt = nowMs - longestWaitMinutes(longestWait) * MS_PER_MIN;
  const rank = (q: QueuedRequest): number => (q.at <= overdueAt ? 0 : reasons.has(q) ? 1 : 2);
  return [...oldest].sort((a, b) => rank(a) - rank(b)).map((q) => {
    const reason = reasons.get(q);
    const jumped = reason ? oldest.slice(0, oldest.indexOf(q)).filter((o) => rank(o) > rank(q)).length : 0;
    return reason && q.cardId && jumped ? { ...q, jump: { cardId: q.cardId, reason, jumped } } : q;
  });
}
