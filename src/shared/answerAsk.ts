/**
 * Answering an open humanQA ask: the ONE code path behind both the ASK ME tab
 * and the task card's Human Q&A. It documents the answer on the card, then asks
 * the harness to unblock the card and mail the assignee or Boss, so an answer
 * from either surface is recorded identically.
 */

import { isQuestionAnswer } from './askAnswerClass';

export interface AskEntry {
  q: string;
  a?: string;
  answeredAt?: string;
  dismissedAt?: string;
  /** A backend key slot (apikey:<backend>): answered only by the phone's masked Save field, never as plain text. */
  secret?: string;
}

export interface AskCard {
  id: string;
  humanQA?: AskEntry[];
}

export interface AnswerApi {
  /** Patch one card on the RAW ledger; `{ ok: false }` when it did not land. */
  patchTask: (id: string, patch: { humanQA: AskEntry[] }) => Promise<{ ok: boolean }>;
  /** Mail the harness so it unblocks the card and notifies the right agent. */
  humanAnswer: (id: string, question: string, answer: string) => Promise<unknown>;
}

/** The card's humanQA with `open` marked answered, and every other OPEN copy of the same question with it. Dismissed entries are never answered. */
export function withAnswer<T extends AskEntry>(qa: T[], open: T, text: string, now: string): T[] {
  return qa.map((e) => (e === open || (!e.a && !e.dismissedAt && e.q === open.q) ? { ...e, a: text, answeredAt: now } : e));
}

/** Answer `open` on `card`. Returns the new humanQA, or null when nothing was saved (the caller keeps the draft).
 *  A question is not an answer (card 656): nothing is written, the ask stays open, and the harness mails it to the Boss. */
export async function answerAsk(
  api: AnswerApi, card: AskCard, open: AskEntry, text: string, now: string = new Date().toISOString()
): Promise<AskEntry[] | null> {
  const answer = text.trim();
  if (!answer || open.secret !== undefined) return null;
  if (isQuestionAnswer(open, answer)) {
    await api.humanAnswer(card.id, open.q, answer);
    return card.humanQA ?? [];
  }
  const humanQA = withAnswer(card.humanQA ?? [], open, answer, now);
  const result = await api.patchTask(card.id, { humanQA });
  if (!result.ok) return null;
  await api.humanAnswer(card.id, open.q, answer);
  return humanQA;
}
