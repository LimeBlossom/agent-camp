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

/** Straight apostrophes, trimmed, opening markdown quotes dropped; case and line breaks kept. */
const cleanAnswer = (a: string): string => a.replace(/[\u2018\u2019]/g, "'").trim().replace(/^[\s`'"*_]+/, '');

/** cleanAnswer, lowercase, collapsed spaces; trailing markdown quotes, . ! and emoji dropped. */
const normAnswer = (a: string): string =>
  cleanAnswer(a)
    .toLowerCase()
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

interface AskOptions { answers?: unknown; approves?: unknown }

const labelsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((l): l is string => typeof l === 'string' && !!normAnswer(l)) : []);

/** What may follow a picked label: the end, a space, closing punctuation or a dash. Not "B-roll", "B's" or "1.5". */
const LABEL_END = /^(?:$|\s|[.,](?!\d)|[;:!?)\]*_`"\u2013\u2014]|-(?=\s)|'(?!\p{L}))/u;
/** "A darker one" opens with an article, not with option A. */
const ARTICLE = /^\s+\p{L}/u;

/** The option an answer opens with and the words after it. The longest label wins, so "Publish later" is not "Publish". */
function pickedOption(labels: string[], a: string): { label: string; rest: string } | undefined {
  const text = cleanAnswer(a);
  for (const label of [...labels].sort((x, y) => y.length - x.length)) {
    const key = cleanAnswer(label);
    if (text.slice(0, key.length).toLowerCase() !== key.toLowerCase()) continue;
    const rest = text.slice(key.length);
    if (!LABEL_END.test(rest) || (key.toLowerCase() === 'a' && ARTICLE.test(rest))) continue;
    return { label, rest };
  }
  return undefined;
}

/** True when `text` names `label` as its own word. A one-letter label matches in its own case only ("a" is a word). */
function namesLabel(text: string, label: string): boolean {
  const key = cleanAnswer(label);
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, key.length === 1 ? 'u' : 'iu').test(text);
}

/** Whole remarks that may follow a picked option and leave it as it is. Words not known here go to the Boss: that costs one Boss
 *  turn, while a change request read as a remark merges work Lime did not approve. */
const REMARKS: ReadonlySet<string> = new Set([
  ...APPROVE_ALLOWLIST, 'please', 'thanks', 'thank you', 'thx', 'as is', 'as-is', 'as shown', 'great', 'perfect', 'nice', 'nice work', 'good work', 'great work',
  'looks great', 'looks nice', 'love it', 'i love it', 'i like it', 'i like this one'
]);
/** A reason for the pick, as a closed phrase: "B because it reads better". Free words after "because" could carry a request. */
const REASON = /^because (?:(?:it|that|this) )?(?:reads|looks|sounds|feels|works|flows|is) (?:(?:much|way|a lot) )?(?:better|clearer|cleaner|nicer|right|good|great)$/;
/** Punctuation between a label, or a comma, and the words after it. */
const LEAD_PUNCTUATION = /^[\s,:)\]*_`"\u2013\u2014-]+/;

/** True when `words` say nothing about how the option should be: empty, a known remark, or a plain reason for the pick. */
function harmlessWords(words: string): boolean {
  const n = normAnswer(words.replace(LEAD_PUNCTUATION, ''));
  return !n || REMARKS.has(n) || REASON.test(n);
}

/** True unless every part of the words after a picked option is known to leave it as it is, so the answer is the Boss's to read.
 *  Closed lists only: reading free English as harmless has merged work Lime asked to have changed. */
function limitsPick(rest: string, others: string[]): boolean {
  return others.some((l) => namesLabel(rest, l)) || !rest.split(/[.!;,\n]+/).every(harmlessWords);
}

/** True when an answer to the ask `entry` opens with an offered label that the ask does not mark as approving. */
export function picksOtherLabel(entry: AskOptions | undefined, a: string): boolean {
  const approves = labelsOf(entry?.approves);
  const pick = pickedOption([...labelsOf(entry?.answers), ...approves], a);
  return !!pick && !approves.some((l) => normAnswer(l) === normAnswer(pick.label));
}

/** True when `a` picks an approving label and says more than a remark: the Boss reads it, and the visual PASS of the work stands. */
export function hedgesApprovingPick(entry: AskOptions | undefined, a: string): boolean {
  const approves = labelsOf(entry?.approves);
  const pick = pickedOption([...labelsOf(entry?.answers), ...approves], a);
  return !!pick && !picksOtherLabel(entry, a) && classifyAskAnswer(entry, a) === 'ambiguous';
}

/** classifyApproveAnswer for an answer to the ask `entry`. An ask that states which of its option labels approve (ask_lime
 *  approve_answers) gives a picked label its meaning: an approving one approves, alone or with words known to leave it as it is, and
 *  with any other words is ambiguous, for the Boss; any other label never approves. An ask without `approves` reads the answer alone. */
export function classifyAskAnswer(entry: AskOptions | undefined, a: string): ApproveClass {
  const read = classifyApproveAnswer(a);
  if (!Array.isArray(entry?.approves)) return read;
  const approving = new Set(labelsOf(entry.approves).map(normAnswer));
  if (approving.has(normAnswer(a))) return 'approve';
  const labels = [...new Set([...labelsOf(entry.answers), ...labelsOf(entry.approves)])];
  const pick = pickedOption(labels, a);
  if (pick && approving.has(normAnswer(pick.label))) {
    if (pick.rest.includes('?')) return read === 'question' ? 'question' : 'ambiguous';
    return limitsPick(pick.rest, labels.filter((l) => l !== pick.label)) ? 'ambiguous' : 'approve';
  }
  if (read !== 'approve') return read;
  if (pick) return 'change';
  return approving.size ? 'approve' : 'ambiguous';
}

/** True when `text` asks a question rather than answering the ask `entry`: the intake leaves the ask open and unanswered. */
export function isQuestionAnswer(entry: object | undefined, text: string): boolean {
  return classifyAskAnswer(entry as AskOptions | undefined, text) === 'question';
}
