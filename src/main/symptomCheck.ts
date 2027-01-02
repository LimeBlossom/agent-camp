// Card 930: a card that claims to fix a reported defect cannot close without a symptom check that shows the symptom on
// the parent commit and not on the branch. Equivalence tests, "replay passed" and "no profile taken" are not proof.

import { campToolCall, campToolEngine, type CampToolEngine } from '../shared/campToolCall';

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

export type SymptomMetric = { name: string; parent: number; branch: number; better: 'lower' | 'higher' };
export type SymptomCheck = {
  command: string; parentSha: string; branchSha: string; parentOutput: string; branchOutput: string;
  branchExit?: number; symptom?: string; fixed?: string; metric?: SymptomMetric;
};

export const SYMPTOM_OUTPUT_MAX_CHARS = 8000;
const SHA = /^[0-9a-f]{7,40}$/i;
const SNIP_ID = /^snip-/;

/** What a worker sends: one line the refusals and the worker mail share. */
export const symptomCheckHow = (engine: CampToolEngine): string => 'Run the command that shows the reported symptom on the parent commit and again on your branch head, then send '
  + 'symptomCheck {command, parentSha, branchSha, parentOutput, branchOutput (verbatim), branchExit, and either symptom + fixed '
  + '(words the parent and branch outputs show) or metric {name, parent, branch, better: "lower"|"higher"} for a perf symptom} '
  + `with ${campToolCall('patch_my_card', engine)}; do not call ${campToolCall('finish_card', engine)} again, the held done replays itself. Equivalence tests, "replay passed" and "no profile taken" are not proof. `
  + 'If you cannot reproduce the symptom on the parent, send cannotReproduce {reason} instead.';

/** A fix card: kind code, flagged bugFix, or from a snip unless the Boss typed bugFix false. Typed data only, never title words. */
export function isFixCard(card: Raw, b: Raw = {}): boolean {
  if ((b.kind ?? card.kind) !== 'code') return false;
  if ((b.merge ?? card.merge) === false) return false;
  const snipOrigin = [card.id, card.followUpOf].some((v) => typeof v === 'string' && SNIP_ID.test(v))
    || (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && a.kind === 'snip'));
  const bugFix = b.bugFix ?? card.bugFix;
  return bugFix === true || (snipOrigin && bugFix !== false);
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** The first wrong field of a symptomCheck value, named, or undefined. */
export function symptomCheckShapeError(v: unknown): string | undefined {
  if (!isRaw(v)) return 'symptomCheck must be an object';
  if (!nonEmpty(v.command)) return 'symptomCheck.command must be the command you ran, as non-empty text';
  for (const f of ['parentSha', 'branchSha'] as const) if (typeof v[f] !== 'string' || !SHA.test(v[f] as string)) return `symptomCheck.${f} must be a commit sha (7 to 40 hex characters)`;
  for (const f of ['parentOutput', 'branchOutput'] as const) {
    if (typeof v[f] !== 'string') return `symptomCheck.${f} must be the verbatim output, as text`;
    if ((v[f] as string).length > SYMPTOM_OUTPUT_MAX_CHARS) return `symptomCheck.${f} is over ${SYMPTOM_OUTPUT_MAX_CHARS} characters: send the lines that show the symptom`;
  }
  if (v.branchExit !== undefined && !Number.isInteger(v.branchExit)) return 'symptomCheck.branchExit must be an integer exit code';
  const words = v.symptom !== undefined || v.fixed !== undefined;
  if (words && v.metric !== undefined) return 'symptomCheck takes either symptom + fixed or metric, not both';
  if (v.metric !== undefined) {
    const m = v.metric;
    if (!isRaw(m) || !nonEmpty(m.name) || typeof m.parent !== 'number' || typeof m.branch !== 'number' || !Number.isFinite(m.parent) || !Number.isFinite(m.branch)
      || (m.better !== 'lower' && m.better !== 'higher')) return 'symptomCheck.metric must be {name, parent: number, branch: number, better: "lower"|"higher"}';
    return undefined;
  }
  if (!nonEmpty(v.symptom) || !nonEmpty(v.fixed)) return 'symptomCheck needs symptom and fixed (words the outputs show), or a metric for a perf symptom';
  return undefined;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A whole-word match: "stutter" does not match inside "stutters". */
const showsWord = (text: string, word: string): boolean => new RegExp(`(^|[^A-Za-z0-9_])${escape(word.trim())}([^A-Za-z0-9_]|$)`, 'i').test(text);
/** A whole-number match: 125 does not match inside 1250 or 1.25. */
const showsNumber = (text: string, n: number): boolean => new RegExp(`(^|[^0-9.])${escape(String(n))}([^0-9.]|\\.(?![0-9])|$)`).test(text);

/** Why a symptom check does not prove the fix, or undefined when it does (parent shows the symptom, the branch does not). */
export function symptomCheckError(check: unknown, engine: CampToolEngine): string | undefined {
  if (check === undefined || check === null) return `symptomCheck is missing. ${symptomCheckHow(engine)}`;
  const shape = symptomCheckShapeError(check);
  if (shape) return shape;
  const c = check as SymptomCheck;
  if (!c.branchOutput.trim()) return 'symptomCheck.branchOutput is empty: paste the branch run output verbatim';
  if (c.branchExit !== undefined && c.branchExit !== 0) return `symptomCheck: the branch run exited ${c.branchExit}, so it shows a failure, not a fix`;
  if (c.parentOutput.trim() === c.branchOutput.trim()) return 'symptomCheck: parentOutput and branchOutput are identical, so the check shows no change';
  if (c.metric) {
    const m = c.metric;
    if (!showsNumber(c.parentOutput, m.parent)) return `symptomCheck: parentOutput does not show the measured ${m.name} ${m.parent}, so the symptom is not shown on the parent`;
    if (!showsNumber(c.branchOutput, m.branch)) return `symptomCheck: branchOutput does not show the measured ${m.name} ${m.branch}`;
    const better = m.better === 'lower' ? m.branch < m.parent : m.branch > m.parent;
    if (!better) return `symptomCheck: ${m.name} is ${m.parent} on the parent and ${m.branch} on the branch, which is not ${m.better}, so the symptom is not fixed`;
    return undefined;
  }
  const symptom = String(c.symptom); const fixed = String(c.fixed);
  if (!showsWord(c.parentOutput, symptom)) return `symptomCheck: parentOutput does not show the symptom "${symptom}", so it does not reproduce the defect`;
  if (showsWord(c.branchOutput, symptom)) return `symptomCheck: branchOutput still shows the symptom "${symptom}"`;
  if (!showsWord(c.branchOutput, fixed)) return `symptomCheck: branchOutput does not show the fixed marker "${fixed}"`;
  return undefined;
}

/** Why a check is stale against the branch head: branchSha must be the head (a prefix of it), parentSha an ancestor of it. */
export function staleShaError(check: SymptomCheck, headSha: string, isAncestor: boolean): string | undefined {
  if (!headSha.toLowerCase().startsWith(check.branchSha.toLowerCase())) {
    return `symptomCheck.branchSha ${check.branchSha} is not the branch head ${headSha.slice(0, 12)}: the check is stale, rerun it on the head`;
  }
  if (!isAncestor) return `symptomCheck.parentSha ${check.parentSha} is not an ancestor of the branch head ${headSha.slice(0, 12)}: run the parent side on the commit the fix starts from`;
  return undefined;
}

/** Whether a symptom check shows the fix at `head`: valid, its branch side run on that head and its parent side on another commit. */
export function provesFixAtHead(check: unknown, head: string | undefined): boolean {
  // The engine only words the error, which is dropped here.
  if (!head || symptomCheckError(check, 'claude-tool-use') !== undefined) return false;
  const { branchSha, parentSha } = check as SymptomCheck;
  const at = head.toLowerCase();
  return at.startsWith(branchSha.toLowerCase()) && !at.startsWith(parentSha.toLowerCase());
}

/** The head a close is judged at: the head review passed, else the head review waits on. */
export function reviewedHead(card: Raw): string | undefined {
  for (const f of ['reviewPassed', 'reviewWait']) {
    const v = card[f];
    if (isRaw(v) && typeof v.head === 'string' && v.head) return v.head;
  }
  return undefined;
}

export type FixCloseError = { kind: 'symptom' | 'unverified' | 'video'; reason: string };

/** The symptom side of the one fix-card close gate: a missing or failing check (the worker's) or a check the harness has
 *  not verified at the reviewed head (infra, so the Boss's). The video side is judged after it in taskPatch. */
export function symptomCloseError(id: string, card: Raw, b: Raw): FixCloseError | undefined {
  if (!isFixCard(card, b)) return undefined;
  const check = b.symptomCheck ?? card.symptomCheck;
  // The closer reads this, not the worker whose engine it would be spelled for.
  const bad = symptomCheckError(check, campToolEngine(undefined));
  if (bad) return { kind: 'symptom', reason: `card ${id} cannot be closed: it fixes a reported defect. ${bad}` };
  const head = reviewedHead(card);
  if (!head) return { kind: 'unverified', reason: `card ${id} cannot be closed: its symptomCheck is unverified, no reviewed head is recorded (infra-unknown)` };
  const v = card.symptomCheckVerified;
  // A check carried across same-patch rebases holds at the head it ran on and every head it was carried to.
  if (isRaw(v) && typeof v.carriedFrom === 'string' && [v.head, v.carriedFrom, ...(Array.isArray(v.heads) ? v.heads : [])].includes(head)
    && v.carriedFrom.toLowerCase().startsWith((check as SymptomCheck).branchSha.toLowerCase())) return undefined;
  const stale = staleShaError(check as SymptomCheck, head, true);
  if (stale) return { kind: 'symptom', reason: `card ${id} cannot be closed: ${stale}` };
  const at = isRaw(v) && typeof v.head === 'string' ? v.head : undefined;
  if (!at) return { kind: 'unverified', reason: `card ${id} cannot be closed: its symptomCheck is unverified, the harness has not checked it against the branch head (infra-unknown)` };
  if (at !== head) return { kind: 'unverified', reason: `card ${id} cannot be closed: its symptomCheck was verified at head ${at.slice(0, 12)}, not the reviewed head ${head.slice(0, 12)}` };
  return undefined;
}
