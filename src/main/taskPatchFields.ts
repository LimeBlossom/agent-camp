/** Card 921: field validation and step planning; split out of taskPatch.ts, moves only. */

import { type BugOrigin, type OriginGit, ROOT_CAUSE_STEP_TITLE, applyOriginPlan, defaultOriginGit, planOriginRow } from './bugOrigin';
import { DIFFICULTIES, isDifficulty } from '../shared/difficulty';
import { laneError } from '../shared/smallLane';
import { effortLevelsError, isEffortLevel } from '../shared/effort';
import { parseModelEntry } from '../shared/modelEntry';
import { secretSlotBackend } from './backendKeys';
import { isWorkKind, workKindError } from '../shared/workKind';
import { cardSteps, currentStep, stepLabel, stepsError } from '../shared/cardSteps';
import { CARD_NEEDS, isCardNeeds } from '../shared/cardNeeds';
import { RESULT_LABELS, isResultLabel, questionShapedResult } from '../shared/resultsFeed';
import { AGENT_PRIORITIES, isTaskPriority } from '../shared/taskPriority';
import { validateApproveAction } from './approvedMerge';
import { TEST_FIX_KIND } from './redOnBase';
import { WORKER_WAIT_FORMS, workerWaitShapeError } from '../shared/waitingOn';
import { isCardOrigin } from '../shared/cardOrigin';
import { TESTS_READY_EVIDENCE_MAX_CHARS } from '../shared/closeFields';
import { symptomCheckShapeError } from './symptomCheck';
import { isVisualAskText } from '../shared/visualAsk';
import { isDesignStep, parseDesignTable, NO_DESIGN_TABLE, NO_DESIGN_ROWS, designRowsMissing, designPartsMissing, type DesignRow } from '../shared/designTable';
import { TASK_STATUSES, Raw, isRaw, text } from './taskPatchShared';

export function parseBody(body: unknown): Raw | null {
  if (isRaw(body)) return body;
  if (typeof body !== 'string') return null;
  try {
    const v = JSON.parse(body) as unknown;
    return isRaw(v) ? v : null;
  } catch { return null; }
}

const TESTS_READY_FORM = 'testsReady must be {"branch": "<branch>", "worktree": "<absolute path>", "head": "<commit sha>", "uncovered": [{"step": <number>, "why": "<text>"}] (or [] when every step has a test), "then"?: "implement"|"handoff"}';
const SHA = /^[0-9a-f]{7,40}$/i;
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/;
export const TESTS_READY_THEN = ['implement', 'handoff'] as const;

/** Card 2005: testsReady.uncovered is a list of {step, why}; [] means every original step has a test. */
const UNCOVERED_FORM = 'testsReady needs "uncovered" as a list: [] when every original proposal step has a test, or one {"step": <number>, "why": "<text>"} per original step these tests do not cover (free text such as "none" is not accepted)';

function uncoveredError(v: unknown): string | null {
  if (!Array.isArray(v)) return UNCOVERED_FORM;
  const seen = new Set<unknown>();
  for (const e of v) {
    if (!isRaw(e) || Object.keys(e).some((k) => k !== 'step' && k !== 'why')) return UNCOVERED_FORM;
    if (typeof e.step !== 'number' || !Number.isInteger(e.step) || e.step < 1 || !text(e.why)) return UNCOVERED_FORM;
    if (seen.has(e.step)) return `testsReady uncovered lists step ${e.step} twice`;
    seen.add(e.step);
  }
  return null;
}

/** The list form as stored on the card: each entry's step and trimmed why, in the order the worker gave. */
export function normalizeUncovered(v: unknown): { step: number; why: string }[] {
  return (v as Raw[]).map((e) => ({ step: e.step as number, why: (e.why as string).trim() }));
}

function badTestsReady(v: unknown): string | null {
  if (v === null) return null; // the Boss clears the checkpoint; planTaskMessage refuses a worker's null
  if (!isRaw(v)) return TESTS_READY_FORM;
  const extra = Object.keys(v).filter((k) => !['branch', 'worktree', 'head', 'then', 'uncovered', 'evidence', 'kind', 'nothingToImplement'].includes(k));
  if (extra.length) return `testsReady field not allowed: ${extra.join(', ')}`;
  if (typeof v.branch !== 'string' || !REF.test(v.branch)) return 'testsReady needs branch, a plain branch name';
  if (typeof v.worktree !== 'string' || !v.worktree.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(v.worktree)) return 'testsReady worktree must be an absolute path';
  if (typeof v.head !== 'string' || !SHA.test(v.head)) return 'testsReady head must be a commit sha';
  const uncovered = uncoveredError(v.uncovered);
  if (uncovered) return uncovered;
  if (v.then !== undefined && !(TESTS_READY_THEN as readonly unknown[]).includes(v.then)) return 'testsReady then must be "implement" or "handoff"';
  if (v.evidence !== undefined && (!text(v.evidence) || v.evidence.length > TESTS_READY_EVIDENCE_MAX_CHARS)) return `testsReady evidence must be the pasted run as text, at most ${TESTS_READY_EVIDENCE_MAX_CHARS} characters`;
  if (v.kind !== undefined && v.kind !== TEST_FIX_KIND) return `testsReady kind must be "${TEST_FIX_KIND}" (the red was a broken test, the product code is correct) or left out`;
  if (v.kind === TEST_FIX_KIND && v.evidence === undefined) return `a "${TEST_FIX_KIND}" testsReady needs "evidence": the run of the new test against a mutation of the code it guards (failing), as text`;
  return null;
}

/** The wait a worker declares while a Unity run of its own is in flight; the other waits are park objects (card 2400). */
export const WAITING_ON_UNITY = 'unity';

/** A worker's status "blocked" is refused: blocked is derived from a wait, and a worker sets one with waitingOn. */
export const BLOCKED_STATUS_REFUSAL = `status "blocked" is derived from a wait, never set by hand. Park a card that waits on something outside you with ${WORKER_WAIT_FORMS}; it leaves your open cards and comes back when the wait ends. For a pick from Lime, message boss the decision instead`;

/** YYYY-MM-DD, optionally with a time and zone, naming a real day: Date.parse alone reads "Jan 5" as 2001 and rolls Feb 30 into March. */
function isIsoDeadline(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const day = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(v)?.[1];
  return day !== undefined && !Number.isNaN(Date.parse(v)) && new Date(day).toJSON()?.startsWith(day) === true;
}

/** The first field with a wrong type, as a reason, or null. */
export function badField(b: Raw, allowBlocked = false): string | null {
  if (b.status !== undefined && !(TASK_STATUSES as readonly unknown[]).includes(b.status) && !(allowBlocked && b.status === 'blocked')) {
    return `status must be one of ${TASK_STATUSES.join(', ')}`;
  }
  for (const f of ['notesAppend', 'briefAppend', 'title']) if (b[f] !== undefined && !text(b[f])) return `${f} must be non-empty text`;
  if (b.waitingOn !== undefined && b.waitingOn !== null && b.waitingOn !== WAITING_ON_UNITY) {
    const bad = workerWaitShapeError(b.waitingOn);
    if (bad) return bad;
  }
  if (b.bugFix !== undefined && typeof b.bugFix !== 'boolean') return 'bugFix must be true or false';
  if (b.captureGrant !== undefined && !(Number.isInteger(b.captureGrant) && (b.captureGrant as number) >= 0)) return 'captureGrant must be a whole number of 0 or more';
  if (b.symptomCheck !== undefined) { const bad = symptomCheckShapeError(b.symptomCheck); if (bad) return bad; }
  if (b.cannotReproduce !== undefined && !(isRaw(b.cannotReproduce) && typeof b.cannotReproduce.reason === 'string' && b.cannotReproduce.reason.trim().length >= 20)) return 'cannotReproduce must be {reason}: at least 20 characters on what you ran on the parent and what it showed';
  if (b.dirtyWorktreeResolution !== undefined && b.dirtyWorktreeResolution !== null && b.dirtyWorktreeResolution !== 'keep' && b.dirtyWorktreeResolution !== 'discard') return 'dirtyWorktreeResolution must be "keep", "discard" or null';
  for (const f of ['result', 'description', 'assignee', 'project', 'notes', 'brief']) if (b[f] !== undefined && typeof b[f] !== 'string') return `${f} must be text`;
  if (b.deadline !== undefined && b.deadline !== null && !isIsoDeadline(b.deadline)) return 'deadline must be an ISO date or null';
  if (b.nickname !== undefined && b.nickname !== null) {
    if (typeof b.nickname !== 'string') return 'nickname must be text';
    const trimmed = b.nickname.trim();
    if (trimmed.length > 20) return 'nickname must be at most 20 characters';
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length > 3) return 'nickname must be at most 3 words';
  }
  if (b.priority !== undefined && !isTaskPriority(typeof b.priority === 'string' ? b.priority.trim().toLowerCase() : b.priority)) return `priority must be one of ${AGENT_PRIORITIES.join(', ')}`;
  if (b.difficulty !== undefined && b.difficulty !== null && !isDifficulty(b.difficulty)) return `difficulty must be one of ${DIFFICULTIES.join(', ')}, or null to clear it`;
  if (b.effort !== undefined && b.effort !== null && !isEffortLevel(b.effort)) return `${effortLevelsError(b.effort)}, or null to clear it`;
  if (b.effortReason !== undefined && typeof b.effortReason !== 'string') return 'effortReason must be text';
  if (b.kind !== undefined && b.kind !== null && !isWorkKind(b.kind)) return `${workKindError(b.kind)}, or null to clear it`;
  if (b.needs !== undefined && b.needs !== null && !isCardNeeds(b.needs)) return `needs must be a list of ${CARD_NEEDS.join(', ')}, or null to clear it`;
  if (b.backloggedAt !== undefined && b.backloggedAt !== null && !text(b.backloggedAt)) return 'backloggedAt must be an ISO time, or null to bring the card back';
  if (b.origin !== undefined && !isCardOrigin(b.origin)) return 'origin must be {"kind": "daily-review", "date": "YYYY-MM-DD"} or {"kind": "session", "project": "..."}, with an optional "proposal" file name';
  if (b.dependsOn !== undefined && !(Array.isArray(b.dependsOn) && b.dependsOn.every((d) => typeof d === 'string'))) return 'dependsOn must be a list of card ids';
  if (b.fence !== undefined && !(Array.isArray(b.fence) && b.fence.every((g) => typeof g === 'string' && g.trim().length > 0))) return 'fence must be a list of non-empty strings';
  if (b.netAllow !== undefined && !(Array.isArray(b.netAllow) && b.netAllow.every((h) => typeof h === 'string' && h.trim().length > 0))) return 'netAllow must be a list of host names';
  if (b.humanQAAppend !== undefined) {
    const qa = b.humanQAAppend;
    if (!isRaw(qa) || !text(qa.q) || (qa.askedAt !== undefined && typeof qa.askedAt !== 'string')) return 'humanQAAppend must be {"q": "...", "askedAt"?: "<iso>", "answers"?: "yes_no" | ["A", "B", ...]}';
    if (qa.answers !== undefined && !isQAAnswers(qa.answers)) return 'humanQAAppend answers must be "yes_no" or two or more option labels';
    if (qa.tokensAsk !== undefined && typeof qa.tokensAsk !== 'boolean') return 'humanQAAppend tokensAsk must be true or false';
    if (qa.approves !== undefined) {
      if (!Array.isArray(qa.approves) || (!qa.approves.length && isRaw(b.approveAction)) || !qa.approves.every((l) => typeof l === 'string' && l.trim())) return 'humanQAAppend approves must be a list of option labels';
      if (!isQAAnswers(qa.answers) || qa.answers === 'yes_no' || !(qa.approves as string[]).every((l) => (qa.answers as string[]).includes(l))) return 'humanQAAppend approves must be option labels from its answers';
      if (qa.tokensAsk !== true && !isRaw(b.approveAction) && !isVisualAskText(qa.q)) return 'humanQAAppend approves needs an on_approve merge, tokens or an image on the same ask';
    }
    if (qa.answers === undefined && qa.secret === undefined && !isRaw(b.approveAction)) return 'humanQAAppend without answers, approveAction (on_approve) or secret is not a decision Lime can answer on the phone or desktop; ask it with ask_lime kind "decision" and answers "yes_no" or the option labels (create_card question_md + answers), or send the note as resultsAppend';
    if (qa.configChange !== undefined) {
      const c = qa.configChange;
      if (!isRaw(c) || ![c.diff, c.base, c.tree, c.why].every(text) || qa.answers !== 'yes_no' || b.approveAction !== undefined) return 'humanQAAppend configChange comes from ask_lime on_approve {"type": "claude-config"}: {diff, base, tree, why} on a yes_no ask with no approveAction';
    }
    if (qa.secret !== undefined) {
      if (!secretSlotBackend(qa.secret)) return 'humanQAAppend secret must be "apikey:<backend>" for a known backend';
      if (qa.answers !== undefined || b.approveAction !== undefined) return 'humanQAAppend secret is a key field; it takes no answers or approveAction';
    }
  }
  if (b.mergesAppend !== undefined) {
    const m = b.mergesAppend;
    if (!isRaw(m) || typeof m.sha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(m.sha) || !text(m.repo) || !text(m.target)) return 'mergesAppend must be {"sha": "<commit>", "repo": "<path>", "target": "<branch>"}';
    if (m.source !== undefined && (typeof m.source !== 'string' || !/^[0-9a-f]{40}$/i.test(m.source))) return 'mergesAppend source must be the full sha of the head the merge was made from';
  }
  if (b.resultsAppend !== undefined) {
    const r = b.resultsAppend;
    if (!isRaw(r) || !text(r.text) || !isResultLabel(r.label)) return `resultsAppend must be {"text": "...", "label": ${RESULT_LABELS.map((l) => `"${l}"`).join(' | ')}}`;
    const asks = questionShapedResult(String(r.text));
    if (asks) return `resultsAppend text asks for Lime's call ("${asks}"); a result has nothing to answer. Send the question as humanQAAppend {"q": "..."}`;
    if (r.images !== undefined || r.videos !== undefined) return 'resultsAppend images and videos are copied and embedded by patch_card; send the patch through patch_card, not a raw task-patch';
    const media = mediaPathInProse(String(r.text));
    if (media) return `resultsAppend text names a ${media.kind} file in plain text (${media.path}); a plain path embeds nothing, so Lime sees text. Send it as resultsAppend ${media.kind === 'video' ? 'videos' : 'images'}: ["${media.path}"] on patch_card and the harness copies it and embeds it.`;
  }
  if (b.approveAction !== undefined && b.approveAction !== null) {
    const bad = validateApproveAction(b.approveAction);
    if (bad) return bad;
    if (b.humanQAAppend === undefined) return 'approveAction must come with the humanQAAppend question it belongs to';
  }
  if (b.difficultyReason !== undefined && typeof b.difficultyReason !== 'string') return 'difficultyReason must be text';
  if (b.engine !== undefined && b.engine !== null) {
    const parsed = parseModelEntry(b.engine);
    if (!parsed.ok) return parsed.reason;
  }
  if (b.engineQuote !== undefined && typeof b.engineQuote !== 'string') return 'engineQuote must be text';
  if (b.backlogQuote !== undefined && typeof b.backlogQuote !== 'string') return 'backlogQuote must be text';
  if (b.kindReason !== undefined && typeof b.kindReason !== 'string') return 'kindReason must be text';
  if (b.merge !== undefined && typeof b.merge !== 'boolean') return 'merge must be a boolean';
  if (b.approvalRequired !== undefined && typeof b.approvalRequired !== 'boolean') return 'approvalRequired must be a boolean';
  if (b.blind !== undefined && typeof b.blind !== 'boolean') return 'blind must be true or false';
  if (b.tests !== undefined && typeof b.tests !== 'boolean') return 'tests must be true or false';
  if (b.lane !== undefined && laneError(b.lane)) return laneError(b.lane) as string;
  if (b.testsReady !== undefined) {
    const bad = badTestsReady(b.testsReady);
    if (bad) return bad;
  }
  if (b.escalate !== undefined && !(isRaw(b.escalate) && text(b.escalate.reason))) return ESCALATE_FORM;
  if (b.steps !== undefined && b.steps !== null) {
    const bad = stepsError(b.steps);
    if (bad) return bad;
  }
  if (b.stepDone !== undefined && !isStepDone(b.stepDone)) return STEP_DONE_FORM;
  return null;
}

const STEP_DONE_FORM = 'stepDone must be {"step": <the current step number>, "summary": "<what the step produced>"}';

function isStepDone(v: unknown): v is { step: number; summary: string } {
  return isRaw(v) && Object.keys(v).every((k) => k === 'step' || k === 'summary')
    && typeof v.step === 'number' && Number.isInteger(v.step) && v.step >= 1 && text(v.summary);
}

/** Why `stepDone` cannot finish its step on `card` (with this patch's steps and testsReady
 *  folded in), or the stepsDone entry to append. */
export function planStepDone(card: Raw, b: Raw, sender: string, now: string, isBoss = false, git: OriginGit = defaultOriginGit): Raw | string {
  const sd = b.stepDone as { step: number; summary: string };
  const after: Raw = { ...card, ...(b.steps !== undefined ? { steps: b.steps ?? undefined } : {}), ...(b.testsReady !== undefined ? { testsReady: b.testsReady } : {}) };
  const cur = currentStep(after);
  if (sd.step !== cur.number) return `stepDone step ${sd.step} is not the current step: ${String(card.id)} is on ${stepLabel(cur)}`;
  if (cur.tests) return `stepDone cannot finish step ${sd.step} (${cur.title}): the tests step finishes with testsReady once its failing tests are committed`;
  if (cur.number === cur.total) return `stepDone cannot finish step ${sd.step}, the last step: finish the card with a done message (it parks the card for review; Camp closes it after merge)`;
  const step = cardSteps(after)[cur.number - 1];
  if (isDesignStep(step)) return planDesignStepDone(card, b, cur.number, sd.summary.trim(), now, sender, isBoss, git, step.title);
  const prior = Array.isArray(card.stepsDone) ? card.stepsDone : [];
  return { stepsDone: [...prior, { step: cur.number, title: step.title, ...(step.kind ? { kind: step.kind } : {}), summary: sd.summary.trim(), by: sender, at: now }] };
}

/** Card 2228: the design stepDone queues Camp's review of the brief's table instead of finishing the step; the review
 *  (designReview.ts) finishes it when clean. The rows are snapshotted so the tests check reads what was reviewed. */
function planDesignStepDone(card: Raw, b: Raw, step: number, summary: string, now: string, sender: string, isBoss: boolean, git: OriginGit, title: string): Raw | string {
  const prior = isRaw(card.designReview) ? card.designReview : undefined;
  if (prior?.held === true && isBoss) {
    // Card 471: the Boss's stepDone on a held design is the override: the step finishes on the held table.
    const { held: _held, findings: _findings, ...kept } = prior;
    const done = Array.isArray(card.stepsDone) ? card.stepsDone : [];
    const title = cardSteps(card)[step - 1]?.title ?? 'design';
    return { designReview: { ...kept, state: 'passed', at: now, bossOverride: true }, stepsDone: [...done, { step, title, kind: 'design', summary, by: sender, at: now }] };
  }
  if (prior?.state === 'pending') return `stepDone refused: the design review of step ${step} is still running; Camp finishes the step or sends it back when it ends`;
  if (prior?.held === true) return `stepDone refused: the design review of step ${step} is held for the Boss after ${String(prior.round ?? '?')} rounds; wait for the Boss's rework`;
  const base = b.brief !== undefined ? b.brief : card.brief;
  const add = typeof b.briefAppend === 'string' ? b.briefAppend.trim() : '';
  const brief = [typeof base === 'string' ? base : '', add].filter(Boolean).join('\n');
  const fromSummary = parseDesignTable(summary);
  const parsed = fromSummary.error === undefined || !(fromSummary.error.startsWith(NO_DESIGN_TABLE) || fromSummary.error === NO_DESIGN_ROWS) ? fromSummary : parseDesignTable(brief);
  if (parsed.error !== undefined) return `stepDone refused: the design step needs a design table in the card brief (${parsed.error})`;
  const review = { state: 'pending', step, rows: parsed.rows, summary, requestedAt: now, ...designRound(prior) };
  // Card 615: a root cause card the harness filed with an origin says where the bug came from; the row is read here.
  const origin = isRaw(card.bugOrigin) && title.trim().toLowerCase() === ROOT_CAUSE_STEP_TITLE ? card.bugOrigin as unknown as BugOrigin : undefined;
  if (!origin) return { designReview: review };
  const plan = planOriginRow(parsed.rows, origin, git);
  if (plan.refusal) return plan.refusal;
  return { designReview: review, bugOrigin: applyOriginPlan(origin, plan) };
}

/** Card 3437: the round this stepDone's review runs. A blocking review moves to the next round and hands it that round's
 *  findings and rows; a review that failed to run retries its round; the first request, or one after a pass, is round 1. */
function designRound(prior: Raw | undefined): Raw {
  const round = typeof prior?.round === 'number' && prior.round >= 1 ? prior.round : 1;
  if (prior?.state === 'blocking') return { round: round + 1, priorFindings: Array.isArray(prior.findings) ? prior.findings : [], priorRows: Array.isArray(prior.rows) ? prior.rows : [] };
  if (prior?.state === 'failed') return { round, ...(prior.noEngineNotified === true ? { noEngineNotified: true } : {}), ...(Array.isArray(prior.priorFindings) ? { priorFindings: prior.priorFindings } : {}), ...(Array.isArray(prior.priorRows) ? { priorRows: prior.priorRows } : {}) };
  return { round: 1 };
}

/** Card 3437: the Boss narrows a passed design to the rows named by test in `designRows` (the rest moved to another
 *  card), so the tests gate asks only for those. Only rows the review passed may be kept. */
export function planDesignRows(card: Raw, names: unknown, now: string): Raw | string {
  if (!Array.isArray(names) || !names.length || !names.every((n) => typeof n === 'string' && n.trim())) return 'designRows must list the test names of the design rows to keep';
  const dr = isRaw(card.designReview) ? card.designReview : undefined;
  if (dr?.state !== 'passed') return `designRows narrows a passed design review; ${String(card.id)}'s design review has not passed`;
  const rows = (Array.isArray(dr.rows) ? dr.rows : []).filter((r): r is DesignRow => isRaw(r) && typeof r.test === 'string');
  const want = names.map((n) => (n as string).trim());
  const unknown = want.filter((n) => !rows.some((r) => r.test === n));
  if (unknown.length) return `designRows may keep only rows the design review passed; not among them: ${unknown.map((n) => `"${n}"`).join(', ')}`;
  return { designReview: { ...dr, rows: rows.filter((r) => want.includes(r.test)), narrowedAt: now, narrowedFrom: rows.length } };
}

/** Card 2228: why a worker's testsReady on a card with a design step is refused, or undefined. The review must have
 *  passed, and the tests at the head must name one test per row the review passed. */
export function designTestsError(card: Raw, ready: { branch: string; worktree: string; head: string }, head: string, titlesAt: (w: string, b: string, h: string) => string[] | undefined): string | undefined {
  if (!cardSteps(card).some(isDesignStep)) return undefined;
  const dr = isRaw(card.designReview) ? card.designReview : undefined;
  if (dr?.state !== 'passed') {
    const now = dr?.state === 'pending' ? 'is still running' : dr?.state === 'blocking' ? 'sent the table back; fix it and send the design stepDone again' : dr?.state === 'failed' ? 'did not run; send the design stepDone again' : 'has not run; finish the design step with stepDone first';
    return `testsReady refused: the design review has not passed (it ${now})`;
  }
  // A card sent back to its design step has no stepsDone entry for it: the earlier pass no longer vouches for the table.
  const stepsDone = Array.isArray(card.stepsDone) ? card.stepsDone : [];
  if (!stepsDone.some((s) => isRaw(s) && s.step === dr.step)) return `testsReady refused: the card was sent back to its design step after the review passed; finish the design step with stepDone again`;
  const rows = (Array.isArray(dr.rows) ? dr.rows : []).filter((r): r is DesignRow => isRaw(r) && typeof r.test === 'string');
  const titles = titlesAt(ready.worktree, ready.branch, head);
  if (!titles) return `testsReady refused: Camp could not read the test names at ${head.slice(0, 9)} on ${ready.branch} to check one test per design row; check the worktree, then send it again`;
  const missing = designRowsMissing(rows, titles);
  if (!missing.length) return undefined;
  return `testsReady refused: the tests cover ${rows.length - missing.length} of ${rows.length} design rows; add a test named for each missing row (Camp found these titles: ${titles.length ? titles.slice(0, TITLES_SHOWN).map((t) => `"${t}"`).join('; ') : 'none'}${titles.length > TITLES_SHOWN ? `; and ${titles.length - TITLES_SHOWN} more` : ''}): ${missing.map((r) => `"${designPartsMissing(r, titles).join('"; "')}" (${r.state}: ${r.path})`).join('; ')}`;
}


/** How many branch test titles the testsReady refusal lists. */
const TITLES_SHOWN = 40;

const ESCALATE_FORM = 'escalate needs a reason: {"escalate": {"reason": "<why a strong model is not enough>"}}';


/** "yes_no", or two or more non-empty option labels: what an ask's answers may be. */
export function isQAAnswers(v: unknown): v is 'yes_no' | string[] {
  return v === 'yes_no' || (Array.isArray(v) && v.length >= 2 && v.every((a) => typeof a === 'string' && a.trim().length > 0));
}

const RESULT_VIDEO_PATH = /\.(?:mp4|m4v|webm|mov|mkv)$/i;
const RESULT_IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** A local video or image path named in resultsAppend text outside a code span or an image embed: prose that Lime sees as text, not media. */
export function mediaPathInProse(text: string): { path: string; kind: 'video' | 'image' } | null {
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ');
  for (const token of prose.split(/[\s()<>"'\[\]]+/)) {
    const p = token.replace(/[.,;:]+$/, '');
    if (!p.includes('/')) continue;
    if (RESULT_VIDEO_PATH.test(p)) return { path: p, kind: 'video' };
    if (RESULT_IMAGE_PATH.test(p)) return { path: p, kind: 'image' };
  }
  return null;
}


