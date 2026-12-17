import { isAbsolute } from 'node:path';

/** Typed Token cost and Coverage fields on a card's close (Lime 2026-12-05): the gates read these
 *  fields, never lines of free text. */

/** Card 2060: the most pasted-run text a tests-only testsReady may carry as its evidence. */
export const TESTS_READY_EVIDENCE_MAX_CHARS = 8000;

export const TOKEN_NETS = ['lower', 'same', 'higher'] as const;
export type TokenNet = (typeof TOKEN_NETS)[number];

export interface TokensField {
  net: TokenNet;
  adds: string;
  removes: string;
  payer: string;
  reason: string;
  /** Written only by the harness when Lime approves the ask; never accepted as input. */
  limeApproval?: string;
}

/** One numbered step's coverage: the shipped commit and its test, or the follow-up card it went to with the reason it
 *  lies outside this card's scope (card 2409: an in-scope gap goes back to the worker, not onto a new card). */
export interface CoverageEntry { step: number; evidence?: string; card?: string; outOfScope?: string }

/** The one-line form of a coverage entry, for close results. */
export const coverageText = (e: CoverageEntry): string =>
  e.card ? `follow-up card ${e.card} (out of scope: ${e.outOfScope ?? ''})` : e.evidence ?? '';

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What net compares; the worker-facing statement every Token cost instruction carries. */
export const TOKEN_NET_RULE = 'net compares Camp\'s running cost after the merge with before it; the cost of doing this card (your turns, wakes, tool calls) never counts';

export const TOKENS_SHAPE = `tokens: {net: "lower"|"same"|"higher", adds, removes (model turns, wakes, mails, nudges, prompt or tool-description text), payer (boss|worker|phone), reason}; ${TOKEN_NET_RULE}`;

/** Why a tokens value is not a valid Token cost, or undefined when it is. */
export function tokensError(v: unknown): string | undefined {
  if (!isObj(v)) return `tokens must be an object: ${TOKENS_SHAPE}`;
  if (!(TOKEN_NETS as readonly unknown[]).includes(v.net)) return `tokens.net must be lower, same or higher`;
  for (const k of ['adds', 'removes', 'payer', 'reason'] as const) if (!text(v[k])) return `tokens.${k} must be non-empty text`;
  if (v.limeApproval !== undefined && !text(v.limeApproval)) return 'tokens.limeApproval must be non-empty text when present';
  return undefined;
}

/** The tokens value without limeApproval: the approval is the harness's to write, so no input may carry it. */
export function stripLimeApproval(v: unknown): unknown {
  if (!isObj(v) || !('limeApproval' in v)) return v;
  const { limeApproval: _dropped, ...rest } = v;
  return rest;
}

const APPROVAL_BOUND_FIELDS = ['net', 'adds', 'removes', 'payer', 'reason'] as const;

/** True when two tokens values agree on every field Lime's approval covers (limeApproval itself is not compared). */
export function sameApprovedTokens(a: unknown, b: unknown): boolean {
  if (!isObj(a) || !isObj(b)) return false;
  return APPROVAL_BOUND_FIELDS.every((k) => a[k] === b[k]);
}

/** A tokens input whose approval is the card's own recorded one, kept while net stays higher (a text-only edit keeps it; net leaving higher drops it). */
export function keepApproval(input: unknown, onCard: unknown): unknown {
  const clean = stripLimeApproval(input);
  if (!isObj(clean) || !isObj(onCard) || !text(onCard.limeApproval)) return clean;
  if (!tokensNetHigher(onCard) || !tokensNetHigher(clean)) return clean;
  return { ...clean, limeApproval: onCard.limeApproval };
}

/** Whether Lime's approval of a net higher merge ask would cover tokens he was not shown: the card is net higher
 *  now and was not net higher when the ask was posted. Text edits at the same level do not reopen it. An ask with no
 *  snapshot key at all (posted before snapshots existed) is not moved: Lime's good on that ask is final and there is
 *  nothing to compare. A null snapshot is a stamped "the card had no tokens", so a net higher card is moved. */
export function tokensMovedSinceAsk(atAsk: unknown, now: unknown): boolean {
  if (atAsk === undefined) return false;
  const higher = (v: unknown): boolean => isObj(v) && v.net === 'higher';
  return higher(now) && !higher(atAsk);
}

/** True when a valid tokens field says net higher. */
export const tokensNetHigher = (v: unknown): boolean => isObj(v) && v.net === 'higher';
export const tokensHasApproval = (v: unknown): boolean => isObj(v) && text(v.limeApproval);

/** The step a coverage entry at list position `index` covers, read the same way by the close path and the reviewer's
 *  accept: an integer; a positive-integer string ("1"); a label opening with the step number, a separator, then a word
 *  ("1 tests", "2: wiring"); a name-only label ("implement: wiring") by its position in the list. Undefined for
 *  anything else (" 2 ", "1.5", "0", ""), which credits no step. */
export function coverageStepOf(step: unknown, index: number): number | undefined {
  if (Number.isInteger(step)) return step as number;
  if (typeof step !== 'string') return undefined;
  if (/^[1-9]\d*$/.test(step)) return Number(step);
  const lead = /^([1-9]\d*)[\s:.)\-]+(?=\p{L})/u.exec(step);
  if (lead) return Number(lead[1]);
  return /^\p{L}/u.test(step) ? index + 1 : undefined;
}

/** The step each entry of a coverage list covers: coverageStepOf, except that a name-only label takes its place among
 *  the unnumbered entries (a reviewer that labels steps by name lists them in order), so a numbered entry ahead of it
 *  does not shift it. The close path and the reviewer's accept both read coverage through this. */
export function coverageStepsOf(coverage: readonly unknown[]): (number | undefined)[] {
  let unnumbered = 0;
  return coverage.map((c, i) => {
    const step = isObj(c) ? c.step : undefined;
    const nameOnly = typeof step === 'string' && /^\p{L}/u.test(step);
    return coverageStepOf(step, nameOnly ? unnumbered++ : i);
  });
}

/** Why coverage does not map every numbered step 1..stepCount to evidence or an out-of-scope follow-up card, or
 *  undefined when it does. `followUpError` judges a named follow-up card (exists, names this card); without it only
 *  the shape is checked. */
export function coverageError(v: unknown, stepCount: number, titles: readonly string[] = [], followUpError?: (card: string) => string | undefined): string | undefined {
  if (!Array.isArray(v)) return 'coverage must be a list of {step, evidence}, one per numbered step';
  if (v.length === 0) return 'coverage needs at least one {step, evidence} entry';
  const seen = new Set<number>();
  const keys = coverageStepsOf(v);
  for (const [i, e] of v.entries()) {
    const key = isObj(e) ? keys[i] : undefined;
    if (!isObj(e) || key === undefined) return 'each coverage entry needs an integer step';
    const step = String(e.step);
    if (e.card !== undefined) {
      if (!text(e.card)) return `coverage step ${step}: card must be the follow-up card id`;
      if (!text(e.outOfScope)) return `coverage step ${step} names follow-up card ${e.card.trim()} with no outOfScope reason: a step inside this card's scope goes back to its worker (send it back); only a step outside it goes to a follow-up card, as {step, card, outOfScope: "<why it is outside this card>"}`;
      const f = followUpError?.(e.card.trim());
      if (f) return `coverage step ${step}: ${f}`;
    } else if (!text(e.evidence)) return `coverage step ${step} needs non-empty evidence (shipped commit and its test), or {step, card, outOfScope} for a step outside this card's scope`;
    seen.add(key);
  }
  for (let i = 1; i <= stepCount; i++) if (!seen.has(i)) return titles[i - 1] ? `coverage is missing step ${i} (${titles[i - 1]})` : `coverage is missing step ${i}`;
  return undefined;
}

/** The one-line form of a valid tokens field, for mail and merge notes. */
export function tokensReviewText(v: unknown): string | undefined {
  if (tokensError(v)) return undefined;
  const t = v as TokensField;
  return `Tokens: adds ${t.adds}; removes ${t.removes}; payer ${t.payer}; net: ${t.net} (${t.reason})${t.limeApproval ? `; Lime approval: ${t.limeApproval}` : ''}`;
}

/** Merge-review verdicts on a close (Lime 2026-12-05): one per finding on the card's merged commits. */
export const REVIEW_VERDICT_SHAPE = 'reviewVerdicts: {"<sha>#<n>": "false"|"fixed" | {"verdict":"real","card":"<follow-up card id>","outOfScope":"<why it is outside this card>"}} for every finding on the merged commits; a real finding inside the card\'s scope is fixed on the card (send it back to its worker) and then judged "fixed"; only one outside its scope goes to a follow-up card, with its outOfScope reason';

export interface ReviewVerdictEntry { verdict: 'real' | 'false' | 'fixed'; card?: string; outOfScope?: string }

/** Normalizes one verdict value, or undefined when it is malformed. */
export function reviewVerdictOf(v: unknown): ReviewVerdictEntry | undefined {
  if (v === 'real' || v === 'false' || v === 'fixed') return { verdict: v };
  if (isObj(v) && (v.verdict === 'real' || v.verdict === 'false' || v.verdict === 'fixed')) {
    if (v.card !== undefined && !text(v.card)) return undefined;
    if (v.outOfScope !== undefined && !text(v.outOfScope)) return undefined;
    return { verdict: v.verdict, ...(text(v.card) ? { card: v.card.trim() } : {}), ...(text(v.outOfScope) ? { outOfScope: v.outOfScope.trim() } : {}) };
  }
  return undefined;
}

/** Why a close's reviewVerdicts do not judge every finding, or undefined when they do. `cardExists` checks follow-up ids. */
export function reviewVerdictsError(v: unknown, findingIds: readonly string[], cardExists: (id: string) => boolean): string | undefined {
  if (!findingIds.length) return v !== undefined && !isObj(v) ? `reviewVerdicts must be an object: ${REVIEW_VERDICT_SHAPE}` : undefined;
  if (v !== undefined && !isObj(v)) return `reviewVerdicts must be an object: ${REVIEW_VERDICT_SHAPE}`;
  const given = isObj(v) ? v : {};
  const missing = findingIds.filter((id) => given[id] === undefined);
  if (missing.length) return `merge-review findings on this card's merged commits have no verdict: ${missing.join(', ')}. Send ${REVIEW_VERDICT_SHAPE}`;
  for (const id of findingIds) {
    const e = reviewVerdictOf(given[id]);
    if (!e) return `reviewVerdicts["${id}"] must be "false", "fixed" or {verdict, card, outOfScope} (a blank card or outOfScope is no value)`;
    if (e.verdict === 'real') {
      if (!e.card || !e.outOfScope) return `finding ${id} is real and not fixed: a finding inside this card's scope goes back to its worker on this card (send it back), is fixed on its branch and then judged "fixed"; only a finding outside its scope closes as {"verdict":"real","card":"<follow-up id>","outOfScope":"<why it is outside this card>"}`;
      if (!cardExists(e.card)) return `finding ${id}: follow-up card ${e.card} does not exist`;
    }
  }
  return undefined;
}

/** A video file the close names: an .mp4 or .webm path. */
export const VIDEO_FILE = /\.(?:mp4|webm)$/i;

/** Why a videoEvidence value is not the absolute path of an existing .mp4/.webm file, or undefined when it is. A relative
 *  path is refused before the filesystem is asked: it would resolve against the process cwd, not the card's worktree. */
export function videoEvidenceError(v: unknown, fileExists: (path: string) => boolean): string | undefined {
  if (!text(v)) return 'videoEvidence must be the path of a video file (text)';
  const p = v.trim();
  if (!isAbsolute(p)) return `videoEvidence ${p} must be an absolute path to the video file`;
  if (!VIDEO_FILE.test(p)) return `videoEvidence ${p} must name a .mp4 or .webm file`;
  if (!fileExists(p)) return `videoEvidence ${p} is not an existing file`;
  return undefined;
}

/** Why a noVideoReason value is not a reason, or undefined when it is. */
export function noVideoReasonError(v: unknown): string | undefined {
  return text(v) ? undefined : 'noVideoReason must be non-empty text';
}
