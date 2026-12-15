/**
 * The card an agent is on, for the side panel's "working on" strip, the roster tiles and the
 * phone rows. It is the harness's own session pick (sessionCards), never a second ordering, so
 * the card shown and the model shown beside it agree (card 2279). Pure, so tests can pin it.
 */

import { isBacklogged } from './backlog';
import { cardNickname } from './cardNickname';
import { sessionCards, type WakeTask } from './dormantWake';
import type { OpenCard } from './openCards';
import { cardColumn } from './waitingOn';

interface CardLike {
  id?: unknown;
  title?: unknown;
  nickname?: unknown;
  status?: unknown;
  assignee?: unknown;
  priority?: unknown;
  backloggedAt?: unknown;
}

export interface CurrentCard {
  id: string;
  title: string;
  nickname: string;
  /** Other `doing` cards the agent also holds. */
  more: number;
  /** Shown from a blocked card the working agent kept running (no doing or startable card). */
  blocked?: boolean;
}

/** Agent statuses that mean no turn is running. */
const RESTING_STATUSES: ReadonlySet<string> = new Set(['idle', 'ghost']);

/** A turn is running, so the agent is on the card the harness started it on. */
export function isWorking(status: unknown): boolean {
  return typeof status === 'string' && !RESTING_STATUSES.has(status);
}

export interface CurrentCardOptions {
  /** The agent is mid-turn: a `todo` or blocked card it was started on counts too. */
  working?: boolean;
  /** The card the live session was started on (the model pick's card): it wins while the agent still holds it open. */
  sessionCardId?: string;
}

const updatedMs = (t: CardLike): number => {
  const ms = Date.parse(String((t as { updatedAt?: unknown }).updatedAt ?? ''));
  return Number.isFinite(ms) ? ms : 0;
};

function asCurrent(top: CardLike, more: number): CurrentCard {
  const title = typeof top.title === 'string' && top.title.trim() ? top.title : (top.id as string);
  return { id: top.id as string, title, nickname: cardNickname(top), more };
}

/** Cards the agent holds: a doing card parked on a wait (review, the merge suite) is in the blocked column, not held. */
const doingIds = (tasks: ReadonlyArray<CardLike>, agentId: string): string[] =>
  tasks.filter((t) => t.assignee === agentId && t.status === 'doing' && !isBacklogged(t) && typeof t.id === 'string' && cardColumn(t, tasks) === 'doing').map((t) => t.id as string);

/** The card the agent's live session was started on while it still holds it open; with no live
 *  session, the first card the harness would start it on (sessionCards), shown when it is `doing`
 *  or the agent is mid-turn. A working agent with neither shows its latest-updated blocked card
 *  (stored or derived, such as a doing card waiting on review). Else null. */
export function currentCard(tasks: ReadonlyArray<CardLike>, agentId: string, opts: CurrentCardOptions = {}): CurrentCard | null {
  const held = opts.sessionCardId
    ? tasks.find((t) => t.id === opts.sessionCardId && t.assignee === agentId && (t.status === 'todo' || t.status === 'doing') && !isBacklogged(t))
    : undefined;
  const next = held ?? sessionCards(agentId, tasks as ReadonlyArray<CardLike & OpenCard & WakeTask>).find((t) => typeof t.id === 'string');
  if (next && (held || opts.working || next.status === 'doing')) {
    return asCurrent(next, doingIds(tasks, agentId).filter((id) => id !== next.id).length);
  }
  if (!opts.working) return null;
  const lastBlocked = tasks
    .filter((t) => t.assignee === agentId && t.status !== 'done' && typeof t.id === 'string' && ['blocked', 'review', 'merging'].includes(cardColumn(t, tasks)))
    .sort((a, b) => updatedMs(b) - updatedMs(a))[0];
  return lastBlocked ? { ...asCurrent(lastBlocked, 0), blocked: true } : null;
}

export interface CardTag {
  /** The shown card first (the one a click opens), then the agent's other `doing` cards. */
  ids: string[];
  /** Condensed name for the tile line. */
  name: string;
}

/** The strip's per-agent card tags, from the same pick as the panel header. */
export function cardTagsFor(tasks: ReadonlyArray<CardLike>, agents: ReadonlyArray<{ id: string; status?: unknown; sessionCardId?: string }>): Record<string, CardTag> {
  const tags: Record<string, CardTag> = {};
  for (const a of agents) {
    const c = currentCard(tasks, a.id, { working: isWorking(a.status), sessionCardId: a.sessionCardId });
    if (!c) continue;
    tags[a.id] = { ids: [c.id, ...doingIds(tasks, a.id).filter((id) => id !== c.id)], name: c.nickname || c.title };
  }
  return tags;
}

interface StoppedCardLike extends CardLike { doneAt?: unknown; testsReady?: unknown; result?: unknown }

/** Why an idle agent's tile should not read as simply resting: it holds a doing card and no done, testsReady or result reached it. */
export function stoppedWhy({ status, tasks, agentId }: { status: string; tasks: ReadonlyArray<StoppedCardLike>; agentId: string }): string | null {
  if (status !== 'idle') return null;
  const card = tasks.find((t) => t.assignee === agentId && t.status === 'doing' && typeof t.id === 'string' && !t.doneAt && !t.testsReady && !t.result);
  if (!card) return null;
  const id = card.id as string;
  return `stopped: card ${id.match(/(\d+)$/)?.[1] ?? id} doing, no done received`;
}

export interface TileInfoInput {
  status: string;
  action?: string;
  /** Condensed name of the card the agent is doing, when it holds one. */
  cardName?: string;
  description?: string;
  project?: string;
}

/** The tile's one context line: the card while working, else the live action, else where the agent lives. */
export function tileInfoLine({ status, action, cardName, description, project }: TileInfoInput): string {
  if (status !== 'idle') {
    if (cardName) return cardName;
    if (action) return action;
  }
  return description?.trim() || project || '';
}
