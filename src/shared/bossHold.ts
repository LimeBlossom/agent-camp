/**
 * Boss holds (card.bossTriage) by cause. A hold is for a ruling only the Boss can give; the three causes below
 * have a next step Camp can take itself, so they are routed there instead of waiting for a mail nobody repeats.
 */

export type BossHoldCause = 'approval' | 'tests-head' | 'stale-branch';
export type BossHoldClass = BossHoldCause | 'boss';

import { hasOpenAsk } from './openAsk';
import { cardHold } from './owedQuestion';

interface HeldCard { bossTriage?: { reason?: unknown } | null }

const APPROVAL = /needs Lime'?s approval/i;
const TESTS_HEAD = /tests-only head|tests-ready checkpoint|tests-step head/i;
const STALE_BRANCH = /fast-forward was refused|merge-base is \S+ and \S+ is now|not an ancestor of the branch|needs a rebase/i;

/** The class a hold belongs to. A writer that knows its cause passes it; the prose regexes are only for a reviewer's
 *  free-text reason and for holds written before the cause existed. */
export function classifyBossHold(card: HeldCard, cause?: BossHoldCause): BossHoldClass {
  if (cause) return cause;
  const reason = card.bossTriage && typeof card.bossTriage.reason === 'string' ? card.bossTriage.reason : '';
  if (APPROVAL.test(reason)) return 'approval';
  if (TESTS_HEAD.test(reason)) return 'tests-head';
  if (STALE_BRANCH.test(reason)) return 'stale-branch';
  return 'boss';
}

/** The harness's own "send it to a reviewer?" ask, by the two shapes it was written in. */
export const isReviewerAskText = (cardId: string, q: string): boolean => /send it to a reviewer\?\*\*/.test(q) || q.startsWith(`${cardId} review wait:`);

/** Who must act on a hold. 'lime' = the card waits on Lime's approval; the writer sets it on bossTriage. */
export type BossHoldWaiter = 'lime' | 'boss';

/** Holds written before `waitingOn` existed fall back to the reason prose for who waits. */
export function holdWaiter(hold: { reason?: unknown; waitingOn?: unknown }): BossHoldWaiter {
  const reason = typeof hold.reason === 'string' ? hold.reason : '';
  return hold.waitingOn === 'lime' || (hold.waitingOn === undefined && APPROVAL.test(reason)) ? 'lime' : 'boss';
}

export interface BossHoldLine { id: string; at: string; title: string; reason: string; waitingOn?: BossHoldWaiter; openAsk?: boolean }

/** Open cards held for the Boss, oldest first. */
export function openBossHolds(tasks: readonly unknown[]): BossHoldLine[] {
  const out: BossHoldLine[] = [];
  for (const t of tasks) {
    const c = t as { id?: unknown; status?: unknown; title?: unknown; humanQA?: unknown } | null;
    if (!c || typeof c.id !== 'string' || c.status === 'done') continue;
    const hold = cardHold(c, tasks);
    if (!hold) continue;
    // hasOpenAsk here and in taskLedger agree: an entry with q, no answer, not dismissed.
    out.push({
      id: c.id,
      waitingOn: holdWaiter(hold),
      openAsk: hasOpenAsk(c),
      at: typeof hold.at === 'string' ? hold.at : '',
      title: typeof c.title === 'string' ? c.title : '',
      reason: typeof hold.reason === 'string' && hold.reason.trim() ? hold.reason.trim() : 'no reason recorded'
    });
  }
  return out.sort((a, b) => (a.at || '~').localeCompare(b.at || '~') || a.id.localeCompare(b.id));
}

/** Ids of open cards held for the Boss itself, oldest first. A card waiting on Lime is not the Boss's to clear, so it is left out. */
export function cardsHeldForBoss(tasks: readonly unknown[]): string[] {
  return openBossHolds(tasks).filter((h) => h.waitingOn !== 'lime').map((h) => h.id);
}

function ageOf(at: string, nowMs: number): string {
  const ms = nowMs - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 0) return 'age unknown';
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : `${hours}h`;
}

/** The post-compact list of holds the Boss can act on, or '' when there are none. A Lime-approval hold with an open ask
 *  is only counted: nothing the Boss does moves it. One with no open ask stays listed, as "ask Lime". */
export function bossHoldsSection(holds: readonly BossHoldLine[], nowMs: number): string {
  if (!holds.length) return '';
  const limeWaiting = (h: BossHoldLine) => h.waitingOn === 'lime' && h.openAsk === true;
  const actionable = holds.filter((h) => !limeWaiting(h));
  const waiting = holds.length - actionable.length;
  const lines = actionable.map((h) => {
    const reason = h.waitingOn === 'lime' ? 'ask Lime (needs his approval, no ask open)' : h.reason.replace(/\s+/g, ' ').slice(0, 220);
    return `- ${h.id} (${ageOf(h.at, nowMs)}) ${h.title.replace(/\s+/g, ' ').slice(0, 100)}: ${reason}`;
  });
  const parts: string[] = [];
  if (lines.length) parts.push(`Cards held for you (boss-triage), oldest first; each waits on your ruling:\n${lines.join('\n')}`);
  if (waiting) parts.push(`${waiting} card${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''} on Lime's approval (asks open); nothing to do.`);
  return `\n\n${parts.join('\n')}`;
}
