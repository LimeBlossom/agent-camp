// A question a finished card owes Lime: typed on the worker's done (or the reviewer's report), and the card
// cannot close until an ask recorded after it is on the card or a related card. The Boss closes it; Camp never does.
import { isBacklogged } from './backlog';
import { relatedIds } from './cardRelations';

export interface OwedQuestion { question: string; options: string[] }

type Raw = Record<string, unknown>;

const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();

export const OWED_QUESTION_SHAPE = 'owedQuestion must be {"question": "...", "options": ["label", "label", ...]} with at least two options';

export function parseOwedQuestion(v: unknown): OwedQuestion | undefined {
  const o = v as { question?: unknown; options?: unknown } | null | undefined;
  if (!o || !text(o.question) || !Array.isArray(o.options) || o.options.length < 2 || !o.options.every(text)) return undefined;
  return { question: o.question.trim(), options: (o.options as string[]).map((s) => s.trim()) };
}

export const OWED_SETTLED_SHAPE = 'owedQuestionSettled must be {"reason": "..."} with a non-empty reason';

/** The open cards whose dependsOn names this one: closing it would let them start. */
export function cardsWaitingOn(id: string, cards: readonly unknown[]): Raw[] {
  return (cards as (Raw | null)[]).filter((c): c is Raw => !!c && c.id !== id && c.status !== 'done' && Array.isArray(c.dependsOn) && c.dependsOn.includes(id));
}

/** The asks on a card that put a question to Lime since it was owed: only those Camp marked at the Boss's write (withAppends). */
function asksSince(card: Raw, since: string): Raw[] {
  return Array.isArray(card.humanQA) ? (card.humanQA as (Raw | null)[]).filter((e): e is Raw => !!e && e.owedAsk === true && text(e.q) && String(e.askedAt ?? '') >= since) : [];
}

const isOpen = (e: Raw): boolean => !text(e.a) && !e.dismissedAt;
/** Lime dismissed the ask himself: Camp marks its own dismissals (a retired ask, a superseded card, a move to Results). */
export const dismissedByLime = (e: { dismissedAt?: unknown; supersededBy?: unknown; movedToResultsAt?: unknown }): boolean => !!e.dismissedAt && !e.supersededBy && !e.movedToResultsAt;

/** True when the card itself carries an ask Lime has yet to answer or dismiss. */
export function askedHere(card: Raw): boolean {
  return asksSince(card, (card.owedQuestion as { at?: string } | undefined)?.at ?? '').some(isOpen);
}

/** The Boss hold on a card: its recorded bossTriage, else the one askHold implies. A held card's wait is derived, so
 *  nothing that ends a bossTriage (a Boss ruling, card 519) can strip it. A held card whose close would be taken reads as ready. */
export function cardHold(card: { bossTriage?: unknown; askHold?: unknown; owedQuestion?: unknown; humanQA?: unknown }, cards?: readonly unknown[]): { at?: unknown; reason?: unknown; waitingOn?: unknown } | undefined {
  if (card.bossTriage && typeof card.bossTriage === 'object') return card.bossTriage;
  const owed = card.owedQuestion as { question?: string; at?: string } | undefined;
  if (!card.askHold || !owed) return undefined;
  if (askRecorded(card as Raw, cards ?? [card])) return { at: owed.at, reason: `ready for the Boss to close: its question for Lime is dealt with (${owed.question})`, waitingOn: 'boss' };
  return { at: owed.at, reason: `owes Lime a question: ${owed.question}`, waitingOn: askedHere(card as Raw) ? 'lime' : 'boss' };
}

/** True once the card may close: the Boss settled the question, or Lime answered or dismissed an ask made since it was
 *  owed (on this card, a related card or a card waiting on this one), or such an ask is open on another card Lime can
 *  still see. An open ask on this card holds it, since closing would hide it. Closing releases the waiting cards, so
 *  each must carry the open ask itself (which then holds it). An ask a newer one retired counts for nothing. */
export function askRecorded(card: Raw, cards: readonly unknown[]): boolean {
  const owed = card.owedQuestion as { at?: string; settled?: unknown } | undefined;
  if (owed?.settled) return true;
  if (askedHere(card)) return false;
  const since = owed?.at ?? '';
  const related = new Set(relatedIds(card.related));
  const waiting = cardsWaitingOn(card.id as string, cards);
  const asked = new Set<unknown>();
  for (const c of cards) {
    // This card is read as given: the closing patch may carry the ask.
    const other = (c as Raw | null)?.id === card.id ? card : (c as Raw | null);
    if (!other || (other !== card && !waiting.includes(other) && !related.has(other.id as string) && !relatedIds(other.related).includes(card.id as string))) continue;
    for (const e of asksSince(other, since)) {
      if (text(e.a) || dismissedByLime(e)) return true;
      if (isOpen(e) && other.status !== 'done' && !isBacklogged(other as { backloggedAt?: string })) asked.add(other.id);
    }
  }
  return asked.size > 0 && waiting.every((w) => asked.has(w.id));
}
