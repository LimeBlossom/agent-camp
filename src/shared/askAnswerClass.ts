/**
 * How an answer to a humanQA ask reads: approve, ambiguous, a change request or a question.
 * Shared so every intake (desktop and card, phone, relay) classifies a reply BEFORE it records it:
 * a question is never written as the ask's answer (card 656).
 */

export type ApproveClass = 'approve' | 'ambiguous' | 'change' | 'question';

/** The whole answers that approve an on_approve merge ask. An answer approves only when all of it, normalised, is one
 *  entry: no lead word with a note, no stripping of questions. Anything else (extra words, a question, a negation) is not
 *  an approval, so nothing can be misread as one. */
export const APPROVE_ALLOWLIST: readonly string[] = ['good', 'yes', 'yep', 'yeah', 'ok', 'okay', 'fine', "it's fine", 'its fine', 'looks good', 'lgtm', 'ship it', 'merge it', 'go ahead', 'approved', 'sounds good'];
/** A question opens with one of these words (an answer that ends in '?' is a question too). */
const QUESTION_LEAD = /^(?:what|why|how|which|should|can)\b/;
/** A negated modal opening a statement ("can't merge", "should not merge") is a rejection, not a question. */
const NEGATED_MODAL_LEAD = /^(?:can't|cannot|can not|couldn't|won't|shouldn't|should not)\b/;
const NEGATIVE = /^(?:no|nope|nah|not|wait|hold|reject(?:ed)?|don'?t|do not|bad)\b/;
/** Allowlist words that, followed by more words, hedge an approval ("good but fix X"): for the Boss, not the worker. */
const HEDGE_LEADS = ['good', 'approve', 'approved', 'merge', 'lgtm', 'looks good', 'ship it', 'merge it', "it's fine", 'fine', 'ok', 'okay', 'yes'];

/** Trim, lowercase, straight apostrophes, collapsed spaces; markdown quotes and trailing . ! and emoji dropped. */
const normAnswer = (a: string): string =>
  a
    .replace(/[\u2018\u2019]/g, "'")
    .trim()
    .toLowerCase()
    .replace(/^[\s`'"*_]+/, '')
    .replace(/[\s`'"*_.!\p{Extended_Pictographic}\u200d\ufe0f]+$/u, '')
    .replace(/\s+/g, ' ');

/** approve: the whole answer is one APPROVE_ALLOWLIST entry. ambiguous: a hedged approve ("good but ..."), a negative or a
 *  question with more said after it, for the Boss. question: ends in '?' or opens with a QUESTION_LEAD word, never recorded
 *  as the ask's answer. change: anything else, for the worker. A conditional note ("merge, after CI passes", "lgtm (once
 *  green)") is never approve: it is not an allowlist entry, and a hedge lead word plus a separator is ambiguous. */
export function classifyApproveAnswer(a: string): ApproveClass {
  const n = normAnswer(a);
  if (!n) return 'ambiguous';
  if (APPROVE_ALLOWLIST.includes(n)) return 'approve';
  if (NEGATIVE.test(n)) return 'ambiguous';
  if (HEDGE_LEADS.some((w) => n.startsWith(w) && /^[\s,;:.!]/.test(n.slice(w.length)))) return 'ambiguous';
  // Card 656: a question is neither a yes nor a no and is never re-asked as a yes/no; the Boss answers it on the card.
  const raw = a.trim().replace(/["')\]]+$/, '');
  if (raw.includes('?') && !raw.endsWith('?')) return 'ambiguous'; // a question with more said after it is mixed
  if (!raw.endsWith('?') && NEGATED_MODAL_LEAD.test(n)) return 'change';
  if (raw.endsWith('?') || QUESTION_LEAD.test(n)) return 'question';
  return 'change';
}

/** Card 596: an ambiguous answer that is a flat no ("No", "Not good enough", "Don't merge this"). A no that waits on something, or
 *  that carries a go-ahead, is still ambiguous. classifyApproveAnswer reads all of these the same as before. */
export function isPlainRejection(a: string): boolean {
  const n = normAnswer(a);
  return /^(?:no|nope|nah|not|reject(?:ed)?|don'?t|do not|bad)\b/.test(n) && !n.includes('?')
    && !/^(?:no (?:problems?|objections?|issues?|worries|concerns?|rush)|not bad|(?:don'?t|do not) (?:wait|hold|worry|bother|ask))\b/.test(n)
    && !/\b(?:until|unless|yet|sure|once|after|when|if)\b/.test(n)
    && !/^no\b.*\b(?:go ahead|merge it|ship it|it'?s fine|looks good|approved)\b/.test(n);
}

/** classifyApproveAnswer for an answer to the ask `entry`: an option label the ask flagged as approving (ask_lime approve_answers)
 *  approves exactly, whatever the label says; any other answer reads as before. */
export function classifyAskAnswer(entry: { approves?: unknown } | undefined, a: string): ApproveClass {
  const approves = Array.isArray(entry?.approves) ? entry.approves : [];
  const n = normAnswer(a);
  if (n && approves.some((l) => typeof l === 'string' && normAnswer(l) === n)) return 'approve';
  return classifyApproveAnswer(a);
}

/** True when `text` asks a question rather than answering the ask `entry`: the intake leaves the ask open and unanswered. */
export function isQuestionAnswer(entry: object | undefined, text: string): boolean {
  return classifyAskAnswer(entry as { approves?: unknown } | undefined, text) === 'question';
}
