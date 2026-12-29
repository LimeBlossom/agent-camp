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

const COMPARATIVES = 'bigger|smaller|larger|darker|brighter|lighter|taller|shorter|longer|wider|narrower|louder|quieter|faster|slower|higher|lower|thicker|thinner|softer|sharper|warmer|cooler|closer|further|earlier';
/** How a thing should look: "thinner", "a bit more translucent", "blue". Named words only: "could it be a bug" and "could it be user
 *  error" ask what is true. */
const QUALITY = String.raw`(?:(?:a (?:bit|little|touch|lot)|slightly|somewhat|much|even|way)\s+)*(?:(?:more|less)\s+(?!than\b|of\b|like\b)\p{L}+|(?:${COMPARATIVES}|dimmer|fainter|heavier|smoother|simpler|cleaner|calmer|stronger|weaker|flatter|clearer|deeper|denser|paler|bolder|translucent|transparent|see-through|red|blue|green|yellow|orange|purple|pink|white|black|gr[ae]y|brown|gold|teal)\b)`;
const POLITE = String.raw`(?:(?:please|maybe|perhaps|possibly|also|just|instead|then)\s+)*`;
/** Words after "make it" that say when, not how. */
const SCHEDULE = String.raw`(?:by|before|until|till|for|to|on|at|in|today|tonight|tomorrow|next|(?:mon|tues|wednes|thurs|fri|satur|sun)day|this (?:week|weekend|month|morning|afternoon|evening|sprint|release))`;
/** "can we make it X", "could you remove the glow", "could it be thinner", "can the smoke be made darker". */
const CHANGE_ASK = new RegExp(String.raw`^(?:(?:so|and|but|also|maybe|actually|please|hey|hm+|then)[\s,]+)*(?:can(?:'t)?|could(?:n't)?)\s+(?:${[
  String.raw`(?:we|you|i)\s+${POLITE}(?:${[
    // Something must say what to make it: "make it?" and "make it by Friday?" ask about the schedule.
    String.raw`make\s+(?:it|this|that|them|these|those|each|every|all|everything)\b(?!\s*(?:[?.!,;]|$)|\s+${SCHEDULE}\b)`,
    // "make the glow thinner", not "make the deadline": a named thing needs how it should look.
    String.raw`make\s+(?:the|its)(?:\s+[\p{L}-]+){1,3}?\s+${QUALITY}`,
    String.raw`(?:have|get|try|keep)\s+(?:it|this|that|them)\s+${QUALITY}`,
    String.raw`(?:change|add|remove|drop|delete|cut|replace|swap|rename|move(?!\s+(?:on|forward|ahead)\b)|adjust|tweak|redo|rework|revert|crop|trim|shorten|lengthen|reduce|increase|lower|raise|dim|brighten|darken|lighten|soften|sharpen|thicken|thin|widen|narrow|shrink|enlarge|fade|hide|center|align|rotate|flip|fix|tone down|get rid of)\b`
  ].join('|')})`,
  String.raw`(?:it|this|that|they|these|those|the(?:\s+[\p{L}-]+){1,3}?)\s+${POLITE}be\s+${POLITE}(?:(?:made\s+)?${QUALITY}|(?:removed|toned down|changed to|replaced (?:with|by)|swapped (?:with|for)|moved (?:to|up|down|left|right))\b)`
].join('|')})`, 'u');
/** Words that make the same opening a question about what is possible or why, not a request. */
const NOT_A_REQUEST = /\b(?:why|how|because|later|still|ever|already|afterwards?|in (?:the )?future|make sure|or (?:is|are|does|do|did|was|will|would|should|shall))\b/;
/** A real question opening a clause, however it is joined: "..., is it using the fluid sim". */
const ASKS_WHETHER = /^(?:what|why|how|which|who|where|(?:is|are|am|was|were|does|did|has|have|had|will|would|can|could|should|shall|when (?:is|are|will|does|do|did))\s+(?:it|this|that|these|those|there|they|we|you|i|the)\b|do\s+(?:we|you|they|i)\b)/;
const CLAUSE_JOIN = /[,:\u2013\u2014()]|\s-\s|\b(?:and|but|or)\b/;
/** Where a statement can hand over to a request: CLAUSE_JOIN without "or", which offers a choice. */
const STATEMENT_JOIN = /[,:\u2013\u2014()]|\s-\s|\b(?=(?:and|but)\b)/g;
/** A lead that asks or doubts something is not a statement ("isn't it too bright", "not sure if it's the sim"). */
const NOT_A_STATEMENT = /^(?:(?:so|and|but|also|hey|hm+|then)[\s,]+)*(?:what|why|how|which|who|where|when|is|are|am|was|were|do|does|did|has|have|had|will|would|can|could|should|shall)(?:n't)?\b|\b(?:if|whether|wonder(?:ing)?|not sure|any idea|know|tell me)\b/;

/** The change request a sentence makes, from its start or after a statement ("it's too bright, can we ..."); else undefined. */
function requestIn(words: string): string | undefined {
  if (CHANGE_ASK.test(words)) return words;
  for (const join of words.matchAll(STATEMENT_JOIN)) {
    const rest = words.slice(join.index + join[0].length).trim();
    if (CHANGE_ASK.test(rest)) return NOT_A_STATEMENT.test(words.slice(0, join.index)) ? undefined : rest;
  }
  return undefined;
}

/** True when the text asks for a change, phrased as a question ("can we make it thinner?"). Every question in it must be such a
 *  request: one real question keeps the ask open. A shape not listed reads as a question, which the Boss answers on the open ask. */
function asksForChange(text: string): boolean {
  let asked = false;
  for (const sentence of cleanAnswer(text).toLowerCase().split(/(?<=[.!?;])\s+|\n+/)) {
    const words = sentence.replace(/^[^\p{L}\p{N}]+/u, '');
    if (sentence.split(CLAUSE_JOIN).map((c) => c.trim()).some((c) => ASKS_WHETHER.test(c) && !CHANGE_ASK.test(c))) return false;
    const request = requestIn(words);
    if (request && !NOT_A_REQUEST.test(request)) asked = true;
    else if (words.includes('?') || QUESTION_LEAD.test(words)) return false;
  }
  return asked;
}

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
  if (asksForChange(raw)) return 'change';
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

/** What may follow a label that opens a reply ending in a question: anything but more of the same word or number ("B-roll", "B's", "1.5"). */
const AFTER_LABEL = /^(?:$|\s|[.,](?!\d)|'(?!\p{L})|-(?![\p{L}\p{N}])|[^\p{L}\p{N}\s.,'-])/u;
/** With no punctuation after the label, these words ask about the option: "B is the smoke one?", "B or C?". */
const ABOUT_LABEL = /^\s+(?:is|isn't|are|was|were|does|doesn't|did|has|will|would|can|could|or|vs|why|how|what|when|where|which|who)\b/i;

/** The words after the option label a reply opens with, or undefined when it opens with none and so may be a question back.
 *  Only for the question check: whether a pick approves is pickedOption's to read. */
function wordsAfterLabel(labels: string[], a: string): string | undefined {
  const text = cleanAnswer(a);
  for (const label of [...labels].sort((x, y) => y.length - x.length)) {
    const key = cleanAnswer(label);
    if (text.slice(0, key.length).toLowerCase() !== key.toLowerCase()) continue;
    const rest = text.slice(key.length);
    if (!AFTER_LABEL.test(rest)) continue;
    // A label on its own line is a pick; only words on the same line can be about the label.
    const ownLine = /^[^\S\n]*\n/.test(rest);
    const aboutLabel = !ownLine && (ABOUT_LABEL.test(rest) || (key.toLowerCase() === 'a' && ARTICLE.test(rest)));
    if (aboutLabel && !asksForChange(rest)) continue;
    return rest;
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
 *  with any other words is ambiguous, for the Boss; any other label never approves. An ask without `approves` reads the answer alone,
 *  except that a reply opening with an option label is never a question. */
export function classifyAskAnswer(entry: AskOptions | undefined, a: string): ApproveClass {
  const labels = [...new Set([...labelsOf(entry?.answers), ...labelsOf(entry?.approves)])];
  const alone = classifyApproveAnswer(a);
  const afterLabel = alone === 'question' ? wordsAfterLabel(labels, a) : undefined;
  const read = afterLabel === undefined ? alone : asksForChange(afterLabel) ? 'change' : 'ambiguous';
  if (!Array.isArray(entry?.approves)) return read;
  const approving = new Set(labelsOf(entry.approves).map(normAnswer));
  if (approving.has(normAnswer(a))) return 'approve';
  const pick = pickedOption(labels, a);
  if (pick && approving.has(normAnswer(pick.label))) {
    if (pick.rest.includes('?')) return read === 'question' ? 'question' : 'ambiguous';
    return limitsPick(pick.rest, labels.filter((l) => l !== pick.label)) ? 'ambiguous' : 'approve';
  }
  if (pick && afterLabel !== undefined) return 'change';
  if (read !== 'approve') return read;
  if (pick) return 'change';
  return approving.size ? 'approve' : 'ambiguous';
}

/** True when `text` asks a question rather than answering the ask `entry`: the intake leaves the ask open and unanswered. */
export function isQuestionAnswer(entry: object | undefined, text: string): boolean {
  return classifyAskAnswer(entry as AskOptions | undefined, text) === 'question';
}