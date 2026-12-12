/**
 * An agent's open cards in work order. The harness starts a worker on the first one, and the
 * nudge, the start message, my-tasks.md and the renderer's "current card" all read this order.
 */

import { isBlockedByDeps } from './taskDeps';
import { priorityRank } from './taskPriority';
import { isCardBlocked } from './waitingOn';

/** The card fields the work order reads. */
export interface OpenCard {
  id?: string;
  assignee?: string;
  status?: string;
  dependsOn?: string[];
  priority?: unknown;
  createdAt?: string;
}

/** Cards without a createdAt (the older ledger entries) sort as oldest. */
const created = (c: OpenCard): number => {
  const t = Date.parse(String(c.createdAt ?? ''));
  return Number.isFinite(t) ? t : -Infinity;
};

/** doing (resume it), then startable todo, then todo waiting on an undone dependsOn, then derived-blocked. */
const group = (c: OpenCard, ledger: readonly OpenCard[]): number => {
  if (c.status === 'blocked' || isCardBlocked(c, ledger)) {
    return isBlockedByDeps(c, ledger) && c.status !== 'doing' ? 2 : 3;
  }
  return c.status === 'doing' ? 0 : 1;
};

/** Open cards in work order: group, then priority, then oldest, then ledger position. */
export function sortOpenCards<T extends OpenCard>(cards: readonly T[], ledger: readonly OpenCard[]): T[] {
  const at = new Map(ledger.map((c, i) => [c, i]));
  const pos = (c: OpenCard): number => at.get(c) ?? ledger.length;
  const groups = new Map(cards.map((c) => [c as OpenCard, group(c, ledger)]));
  const groupOf = (c: OpenCard): number => groups.get(c) ?? group(c, ledger);
  return [...cards].sort((a, b) => groupOf(a) - groupOf(b)
    || priorityRank(a.priority) - priorityRank(b.priority)
    || created(a) - created(b)
    || pos(a) - pos(b));
}

/** The agent's startable todo/doing cards, in work order (excludes any derived-blocked card). */
export function openCards<T extends OpenCard>(agentId: string, tasks: readonly T[]): T[] {
  return sortOpenCards(
    tasks.filter((c) => c.assignee === agentId && (c.status === 'todo' || c.status === 'doing') && !isCardBlocked(c, tasks)),
    tasks
  );
}

/** The card a session starting now runs: the named card (an SDK wake's lead card) when it is open, else the agent's
 *  first open card (what a PTY fresh start names). Undefined when nothing open matches. */
export function sessionCardOf<T extends OpenCard>(agentId: string, tasks: readonly T[], cardId?: string): T | undefined {
  const open = openCards(agentId, tasks);
  return cardId === undefined ? open[0] : open.find((c) => c.id === cardId);
}

/** sessionCardOf as the id and pool claim a halt compares, so a restart on the same claim is told from new work. */
export function sessionWorkOf(agentId: string, tasks: readonly (OpenCard & { claimId?: string })[], cardId?: string): { cardId?: string; claimId?: string } {
  const card = sessionCardOf(agentId, tasks, cardId);
  if (!card || typeof card.id !== 'string') return {};
  return typeof card.claimId === 'string' ? { cardId: card.id, claimId: card.claimId } : { cardId: card.id };
}
