import { cardHeldOff } from '../shared/projectSwitches';
import { mailedCardId, mailWakesAgent } from '../shared/dormantWake';
import { readProjectSwitches } from './projectSwitches';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

/** Whether the card's project is off. */
export function heldOff(this: HiveManager, card: unknown): boolean {
  return cardHeldOff(card, readProjectSwitches(this.root()), () => (this.readLedger() ?? []) as HiveTask[]);
}

export function heldOffId(this: HiveManager, cardId: string): boolean {
  const switches = readProjectSwitches(this.root());
  if (!switches.holdAll && !switches.off.length) return false;
  const cards = (this.readLedger() ?? []) as HiveTask[];
  return cardHeldOff(cards.find((t) => t?.id === cardId), switches, () => cards);
}

/** The cards of a project that is off, of `agentId` or of everyone. */
export function heldOffCards(this: HiveManager, agentId?: string): HiveTask[] {
  const switches = readProjectSwitches(this.root());
  if (!switches.holdAll && !switches.off.length) return [];
  const cards = (this.readLedger() ?? []) as HiveTask[];
  return cards.filter((t) => !!t && (agentId === undefined || t.assignee === agentId) && cardHeldOff(t, switches, () => cards));
}

/** Whether `agentId` owns, or was spawned for, an unfinished card a switch holds. Its session is parked, not finished. */
export function holdsHeldCard(this: HiveManager, agentId: string): boolean {
  const held = this.heldOffCards().filter((t) => t.status !== 'done');
  if (!held.length) return false;
  const spawnedFor = this.registry().agents[agentId]?.spawnedFor;
  return held.some((t) => t.assignee === agentId || !!spawnedFor?.includes(t.id));
}

/** Result mail that may name no card. */
const RESULT_SENDERS = new Set(['job-runner', 'unity-broker', 'credits-job']);

/** The doing cards a session may be resumed on after a Camp restart. */
export function resumableCardIds(this: HiveManager, agentId: string): string[] {
  return ((this.readLedger() ?? []) as HiveTask[])
    .filter((t) => t?.assignee === agentId && t.status === 'doing' && typeof t.id === 'string' && !this.heldOff(t))
    .map((t) => t.id);
}

/** The unread mail that may wake or nudge a worker: not mail about a held card. It stays unread until the
 *  card's project is on again. The Boss's mail and Lime's own messages always count. */
export function wakingInbox(this: HiveManager, agentId: string, inbox: ReturnType<HiveManager['inbox']> = this.inbox(agentId)): ReturnType<HiveManager['inbox']> {
  const held = this.heldOffCards();
  if (!held.length || agentId === this.registry().godId) return inbox;
  // With every doing card held, a result that names no card can only belong to one of them.
  const allHeld = held.some((c) => c.assignee === agentId && c.status === 'doing') && !this.resumableCardIds(agentId).length;
  return inbox.filter((m) => m.from === 'human' || !mailWakesAgent(m) ||
    !((allHeld && RESULT_SENDERS.has(m.from) && !(m as { cardId?: unknown }).cardId) || mailedCardId(held, [m]) || held.some((c) => (m as { rework?: unknown; cardId?: unknown }).rework === c.id || (m as { cardId?: unknown }).cardId === c.id)));
}
