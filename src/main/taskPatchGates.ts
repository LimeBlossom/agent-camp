/** Card 921: close and done gates: the refusals a close or done runs into; split out of taskPatch.ts, moves only. */

import { cardSteps } from '../shared/cardSteps';
import { hasOpenAsk } from '../shared/openAsk';
import { classifyApproveAnswer } from './approvedMerge';
import { coverageError, noVideoReasonError, reviewVerdictsError, tokensError, tokensHasApproval, tokensNetHigher, videoEvidenceError } from '../shared/closeFields';
import { statSync } from 'node:fs';
import { symptomCloseError, type FixCloseError } from './symptomCheck';
import { spawnSync } from 'node:child_process';
import { Raw, TaskMessageInput, BranchHeadRead, isRaw, text } from './taskPatchShared';

/** Process claim (test/process-claims-review.test.cjs): what reviewVerdictsCloseError refuses. */
export const UNJUDGED_CLAIM = 'Merge-review verdicts are the reviewer\'s to set; a close over unjudged findings is refused';

/** Why a close leaves merge-review findings unjudged or a real one neither fixed nor out of scope on a follow-up card, or undefined. */
export function reviewVerdictsCloseError(card: Raw, b: Raw, cards: readonly Raw[], findingIds: readonly string[], reviewerId: string | readonly string[] | undefined, archived: (id: string) => boolean): string | undefined {
  if (b.merge === false || card.merge === false) return undefined;
  const seats = typeof reviewerId === 'string' ? [reviewerId] : (reviewerId ?? []);
  const seat = seats.length ? seats.join(' or ') : undefined;
  // Card 2441: with a reviewer on the floor, only the verdicts it set count; the Boss no longer judges findings.
  const given = seat
    ? (typeof card.reviewVerdictsBy === 'string' && seats.includes(card.reviewVerdictsBy) ? card.reviewVerdicts : undefined)
    : (b.reviewVerdicts !== undefined ? b.reviewVerdicts : card.reviewVerdicts);
  const e = reviewVerdictsError(given, findingIds, (id) => cards.some((c) => c.id === id) || archived(id));
  return e ? `card ${String(card.id)} cannot be closed: ${e}${seat ? ` (merge-review verdicts come from the reviewer, ${seat}: it records them with its review_verdict tool, finding + verdict, and no review card is needed)` : ''}` : undefined;
}

/** What closing time refuses, from any sender: workers have packed up, so a card
 *  assigned or (re)opened now would only start work the floor is shutting down on. */
export const CLOSING_REFUSAL = 'wrap-up is in progress, so cards cannot be assigned or moved to todo/doing until it ends; park with notes, result or done instead';

/** Process claims (test/process-claims.test.cjs). Prompts and docs interpolate them. */
export const CLOSE_CLAIM = 'Only review closes a card (the reviewer\'s accept, Lime\'s approval or the Boss).';
export const UNCOVERED_CLAIM = 'the harness refuses done on a card whose uncovered steps lack typed `coverage` (unless `merge: false`)';
export const NET_HIGHER_CLAIM = 'a higher net needs Lime\'s approval on the card';
/** Lime's rule: a worker never sets done itself; Camp closes a card once the reviewer has passed and merged it with complete paperwork. */
export const DONE_REFUSAL = 'a worker cannot set a card to done; send a done message (sha, tests, evidence, tokens, coverage) and write your brief, and Camp closes the card after review and merge';


/** The Boss closed a card whose branch head the full-suite auto-merge check declined (card 1888). */
export const SUITE_DECLINE_REFUSAL = (id: string, failing: readonly string[], head: string): string =>
  `card ${id} cannot be closed: the full-suite auto-merge check declined its branch at ${head.slice(0, 8)}. Failing: ${failing.length ? failing.join('; ') : 'see the card notes'}. Send it back (status doing) for a fix, or close with merge: false to drop it; a new head re-runs the suite`;

/** A failed gate rebase names no tests: the done must bring a new head. */
export const GATE_REBASE_REFUSAL = (id: string, head: string, reason: string): string =>
  `card ${id} cannot be closed: the Camp gate could not land its branch at ${head.slice(0, 8)}: ${reason.slice(0, 400)}. Rebase the branch onto the target and send the done again; the same head fails the same way`;

/** The declined branch cannot be read now, so the close cannot show it moved past the decline: fail closed. */
export const SUITE_DECLINE_UNREADABLE_REFUSAL = (id: string, branch: string, head: string): string =>
  `card ${id} cannot be closed: the full-suite auto-merge check declined ${branch} at ${head.slice(0, 8)}, and that branch's current head could not be read to show it has moved. Fix the repo or branch so it can be read and close again, or close with merge: false to drop it`;

type OpenSuiteDecline =
  | { kind: 'declined'; failing: string[]; head: string; reason: string }
  | { kind: 'unreadable'; branch: string; head: string };

/** The recorded decline while it still holds for the branch: declined at its head, unreadable (fails closed), or
 *  undefined once the branch has moved on or is gone. */
export function openSuiteDecline(card: Raw, b: Raw, headOf?: TaskMessageInput['branchHead']): OpenSuiteDecline | undefined {
  const d = card.suiteDecline;
  if (b.merge === false || card.merge === false || !isRaw(d) || typeof d.head !== 'string' || typeof d.branch !== 'string' || typeof d.repo !== 'string') return undefined;
  const read: BranchHeadRead = headOf ? headOf({ repo: d.repo, branch: d.branch, head: d.head }) : { state: 'unreadable' };
  if (read.state === 'gone') return undefined;
  if (read.state === 'unreadable') return { kind: 'unreadable', branch: d.branch, head: d.head };
  if (read.sha !== d.head) return undefined;
  return { kind: 'declined', head: d.head, reason: typeof d.reason === 'string' ? d.reason : '', failing: Array.isArray(d.failing) ? d.failing.filter((f): f is string => typeof f === 'string') : [] };
}

export const CLOSED_REFUSAL = (id: string): string => `card ${id} is already done; a worker cannot change its status. If work remains, say so in a message to boss and Camp reopens it`;

/** A worker's done must leave a clean worktree and a brief recording what was done and what is left. */
export const DIRTY_REFUSAL = (files: readonly string[]): string =>
  `your worktree has ${files.length} uncommitted file${files.length > 1 ? 's' : ''} (${files.slice(0, 8).join(', ')}${files.length > 8 ? ', ...' : ''}); commit them (a new Unity .cs needs its .meta too) or remove them, then hand the card off again`;
export const BRIEF_REFUSAL = 'write the card\'s "brief" before sending your done; record what was done, files/branches/commits, gotchas, decisions, how to verify, and what is left';

/** The Boss closed a tests-first card whose tests left proposal steps uncovered, with nothing visible picking them up. */
/** The count and titles coverageError needs, so a missing step is named by its title. */
export const stepsFor = (steps: { title: string }[]): [number, string[]] => [steps.length, steps.map((x) => x.title)];
/** The card as this patch leaves its steps: a patch-supplied steps list replaces the stored one. */
export const withPatchSteps = (card: Raw, b: Raw): Raw => (b.steps !== undefined ? { ...card, steps: b.steps } : card);
const stepList = (card: Raw, b: Raw): string => cardSteps(withPatchSteps(card, b)).map((x, i) => `step ${i + 1}: ${x.title}`).join('; ');

const UNCOVERED_REFUSAL = (steps: string, id: string, all: string): string => `card ${id} cannot be closed: its tests-first handoff left these proposal steps uncovered: ${steps}. A step inside the card's scope goes back to its worker: send it back (status doing). Or record the typed coverage field, one entry per original numbered step, every one of: ${all}: {step, evidence} (shipped commit and its test), or, only for a step outside this card's scope, {step, card, outOfScope} naming a follow-up card that depends on ${id}, lists it in related, or names it in its title, description or brief (full id, or the counter as in "card 1973" in title or description), and why the step lies outside the card`;

const NO_UNCOVERED = /^\W*none\b\W*$/i;

/** Game projects whose visible gameplay a Boss close must show on video (Lime 2026-12-05). */
const GAME_VIDEO_PROJECTS = new Set(['WWR', 'HoverboardHostile', 'ChillSeekers', 'DoggosInDungeon']);
const SNIP_ID = /^snip-/;

const VIDEO_REFUSAL = (id: string, project: string): string =>
  `card ${id} cannot be closed: video evidence is required for a ${project} code card that came from a snip (snip- id, followUpOf, or snip attachment) or was created with bugFix: true (a snip that asks for new content, not a fix, is closed with bugFix: false). Pass videoEvidence: the path of an existing .mp4 or .webm file of the running game (or attach a video-kind attachment); or, when the change has no visible effect (headless-only logic), pass noVideoReason: the reason text; or close with merge: false. Words in the title, description, result or notes do not count`;

const RENDERER_PATH = /^src\/renderer\//;
const PNG_PATH = /\S+\.png\b/i;
const NO_SCREENSHOT = /\bNo screenshot:\s*\S/i;

const SCREENSHOT_REFUSAL = (id: string): string =>
  `card ${id} cannot be closed: its branch changes src/renderer/**, so a PokeCamp close needs a screenshot. Put the .png path of a screenshot of the running UI in result or notesAppend (or attach an image); or, when the change has no visible effect, write "No screenshot:" and the reason in result or notesAppend; or close with merge: false`;

/** The branch a PokeCamp card's work sits on: the approved-merge action (its head is the final work), else the tests-first handoff. */
function cardBranch(card: Raw): { worktree: string; branch: string; head: string } | undefined {
  for (const src of [card.approveAction, card.testsReady]) {
    if (isRaw(src) && typeof src.worktree === 'string' && typeof src.branch === 'string' && typeof src.head === 'string') return { worktree: src.worktree, branch: src.branch, head: src.head };
  }
  return undefined;
}

/** The live head of a card's work, read from its worktree (tests-first handoff, else the approved-merge action): the head a
 *  send-back rejects (card 2450). The stored head goes stale once the worker commits past it, so it is only the fallback. */
export function sentBackWorkHead(card: Raw, readHead: (worktree: string, branch?: string) => string | undefined = gitWorktreeHead): string | undefined {
  // Card 2762: a worker reuses one worktree across cards, so its checked-out HEAD can belong to another card. When the
  // source names a branch, the head is that branch's tip, never the worktree's HEAD.
  const sources = [card.testsReady, card.approveAction].filter(isRaw);
  const src = sources.find((s) => typeof s.worktree === 'string');
  const worktree = src?.worktree as string | undefined;
  const branch = typeof src?.branch === 'string' ? src.branch : undefined;
  const live = worktree ? readHead(worktree, branch) : undefined;
  return live ?? sources.map((s) => s.head).find((h): h is string => typeof h === 'string');
}

function gitWorktreeHead(worktree: string, branch?: string): string | undefined {
  const r = spawnSync('git', ['-C', worktree, 'rev-parse', branch ? 'refs/heads/' + branch : 'HEAD'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** Why a close of a PokeCamp card whose branch diff touches src/renderer/** lacks a screenshot, or undefined. A card with
 *  no recorded branch closes with a logged warning: the diff cannot be read. */
export function screenshotCloseError(id: string, card: Raw, b: Raw, branchFiles: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[]): string | undefined {
  if ((b.project ?? card.project) !== 'PokeCamp') return undefined;
  const br = cardBranch(card);
  if (!br) { console.warn(`screenshot gate: card ${id} has no recorded branch; close allowed unchecked`); return undefined; }
  let files: string[];
  try { files = branchFiles(br.worktree, br.branch, br.head, (Array.isArray(card.merges) ? card.merges : []).flatMap((x) => (isRaw(x) && typeof x.sha === 'string' ? [x.sha] : []))); } catch (e) { console.warn(`screenshot gate: card ${id} branch unreadable (${(e as Error).message}); close allowed unchecked`); return undefined; }
  if (!files.some((p) => RENDERER_PATH.test(p))) return undefined;
  const words = [b.result, b.notesAppend, card.result, card.notes].map((v) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v))).join('\n');
  if (PNG_PATH.test(words) || NO_SCREENSHOT.test(words)) return undefined;
  if (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && (a.kind === 'image' || a.kind === 'screenshot'))) return undefined;
  return SCREENSHOT_REFUSAL(id);
}

const TOKEN_REVIEW_REFUSAL = (id: string, why: string): string =>
  `card ${id} cannot be closed: send the typed tokens field on the close patch (a "Tokens:" line in text no longer counts). ${why}`;

const HIGHER_REFUSAL = (id: string): string =>
  `card ${id} cannot be closed: tokens.net is higher, so it needs Lime's approval: ask_lime with tokens (on_approve for a merge, or a yes_no question); the harness records limeApproval when Lime approves`;

/** When the 1979 merge made ask_lime carry tokens: an untagged yes_no ask made before this still bridges to a net higher close. */
const TOKENS_ASK_CUTOFF_MS = Date.parse('2026-12-06T19:59:01Z');

/** True when a yes_no entry may approve a net higher close: it carries tokensAsk, or was asked before the cut-off. */
function countsAsTokenAsk(e: Raw): boolean {
  if (e.tokensAsk === true) return true;
  const at = typeof e.askedAt === 'string' ? Date.parse(e.askedAt) : NaN;
  return Number.isFinite(at) && at < TOKENS_ASK_CUTOFF_MS;
}

/** The text of Lime's approval when the card's latest answered yes_no ask that counts (tokensAsk, or asked before
 *  the cut-off) was answered Yes, else undefined. A later untagged ask is not a tokens question and never counts. */
export function limeYesOnCard(card: Raw): string | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const last = [...qa].reverse().find((e): e is Raw => isRaw(e) && e.answers === 'yes_no' && typeof e.a === 'string' && !e.dismissedAt && countsAsTokenAsk(e));
  if (!last || classifyApproveAnswer(last.a as string) !== 'approve') return undefined;
  return `Lime answered Yes to "${String(last.q ?? '').slice(0, 60)}" on ${String(last.answeredAt ?? '').slice(0, 10)}`;
}

/** True when the quote is the text of one of the card's answered, undismissed humanQA entries (case- and spacing-insensitive, containing it). */
export function limeAnswerQuoted(card: Raw, quote: unknown): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const q = typeof quote === 'string' ? norm(quote) : '';
  if (!q) return false;
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  return qa.some((e) => isRaw(e) && !e.dismissedAt && typeof e.a === 'string' && norm(e.a).includes(q));
}

/** The tokens field a close is judged on: the patch's own, else the one already on the card. */
function closeTokens(card: Raw, b: Raw): unknown {
  return b.tokens !== undefined ? b.tokens : card.tokens;
}

/** Why a PokeCamp close lacks a valid Token cost, or undefined. net higher needs Lime's approval on the field
 *  unless the harness hold was already cleared. */
export function tokensCloseError(id: string, card: Raw, b: Raw): string | undefined {
  const t = closeTokens(card, b);
  const err = tokensError(t);
  if (err) return TOKEN_REVIEW_REFUSAL(id, err);
  if (tokensNetHigher(t) && !tokensHasApproval(t) && !netHigherApproved(card)) return HIGHER_REFUSAL(id);
  return undefined;
}

/** Why a close patch fails the typed fields, judged on the card and the whole ledger: the one check the planner
 *  and the patch_card tool share. */
export function closeFieldsReason(card: Raw, b: Raw, cards: Raw[], archived: (id: string) => boolean, findingIds: readonly string[] = [], reviewerId?: string | readonly string[]): string | undefined {
  const id = String(card.id);
  if (b.tokens !== undefined) { const e = tokensError(b.tokens); if (e) return e; }
  if (b.coverage !== undefined) { const e = coverageError(b.coverage, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id)); if (e) return e; }
  if (b.reviewVerdicts !== undefined) { const e = reviewVerdictsError(b.reviewVerdicts, [], () => true); if (e) return e; }
  if (b.status !== 'done') return undefined;
  if ((b.project ?? card.project) === 'PokeCamp' && b.merge !== false && card.merge !== false) {
    const e = tokensCloseError(id, card, b);
    if (e) return e;
  }
  const rv = reviewVerdictsCloseError(card, b, cards, findingIds, reviewerId, archived);
  if (rv) return rv;
  return uncoveredRefusal(card, b, cards);
}

export interface AutoCloseCtx {
  findingIds: readonly string[];
  /** A follow-up card swept to the done archive still settles its finding. */
  archived: (id: string) => boolean;
  /** Card 2441: the floor's reviewer seats, whose verdicts alone count. */
  reviewerId?: string | readonly string[];
  exists: (path: string) => boolean;
  branchFiles: (worktree: string, branch: string, head: string, mergedShas?: string[]) => string[];
  /** A check with nothing to merge: the visual-judgment kind alone does not hold its close. */
  verdictOnly?: boolean;
}
/** Whether Camp may close a merged card from the worker's own paperwork, and if not, whose move it is: the worker
 *  (a field is missing or wrong) or Lime (an approval or an open ask is pending). */
export type AutoCloseVerdict = { close: true } | { close: false; who: 'worker' | 'lime' | 'boss'; reason: string };

export function autoCloseVerdict(card: Raw, cards: Raw[], ctx: AutoCloseCtx): AutoCloseVerdict {
  const id = String(card.id);
  const lime = (reason: string): AutoCloseVerdict => ({ close: false, who: 'lime', reason });
  if (card.approvalRequired === true || (card.kind === 'visual-judgment' && !ctx.verdictOnly) || hasOpenAsk(card as never)) return lime('the card needs Lime\'s approval or has an open ask');
  if (tokensNetHigher(card.tokens) && !tokensHasApproval(card.tokens) && !netHigherApproved(card)) return lime('tokens.net is higher, so it needs Lime\'s approval');
  const worker = (reason: string): AutoCloseVerdict => ({ close: false, who: 'worker', reason });
  const boss = (reason: string): AutoCloseVerdict => ({ close: false, who: 'boss', reason });
  // A blocked card stays blocked until the Boss closes it, however complete its paperwork is.
  if (card.status === 'blocked') return boss('the card is blocked, so only the Boss closes it');
  // Judging findings and the video gate are Boss-only fields, so a card that owes either is the Boss's to close.
  const owed = reviewVerdictsCloseError(card, {}, cards, ctx.findingIds, ctx.reviewerId, ctx.archived);
  if (owed) return boss(owed);
  // Card 930: one fix-card gate. A missing or failing symptom check is the worker's; an unverified one or a missing video is the Boss's.
  const fix = fixCloseError(id, card, {}, ctx.exists);
  if (fix) return fix.kind === 'symptom' ? worker(fix.reason) : boss(fix.reason);
  const coverage = derivedCoverage(card);
  const cov = coverageError(coverage, ...stepsFor(cardSteps(card)), followUpError(cards, id));
  if (cov) return worker(cov);
  const fields = closeFieldsReason(card, { status: 'done', coverage }, cards, ctx.archived, ctx.findingIds, ctx.reviewerId);
  if (fields) return worker(fields);
  const shot = screenshotCloseError(id, card, {}, ctx.branchFiles);
  if (shot) return worker(shot);
  return { close: true };
}

/** Card 2231fu: the coverage a harness close uses, so a worker is asked only for a step nothing else accounts for.
 *  Per step, in order: the worker's own entry, the reviewer's typed reviewPassed.coverage entry, a test at the tests-first
 *  handoff's head (the step is not in testsReady.uncovered), or the reviewer's pass over a step the handoff declared
 *  untested. A step with none of these stays out, so coverageError names it. Undefined when nothing applies. */
export function derivedCoverage(card: Raw): unknown {
  const own = card.coverage;
  const count = cardSteps(card).length;
  if (!coverageError(own, count)) return own;
  const entries = new Map<number, Raw>();
  const take = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      const step = isRaw(e) ? Number(e.step) : NaN;
      if (Number.isInteger(step) && !entries.has(step) && !coverageError([e], 0)) entries.set(step, e as Raw);
    }
  };
  take(own);
  const passed = isRaw(card.reviewPassed) ? card.reviewPassed : undefined;
  take(passed?.coverage);
  const ready = isRaw(card.testsReady) ? card.testsReady : undefined;
  const untested = new Map<number, string>();
  if (ready && Array.isArray(ready.uncovered)) {
    for (const u of ready.uncovered) if (isRaw(u) && Number.isInteger(u.step)) untested.set(u.step as number, String(u.why ?? ''));
    const sha = (v: unknown): string => String(v ?? '').slice(0, 8);
    for (let step = 1; step <= count; step++) {
      if (entries.has(step)) continue;
      const why = untested.get(step);
      if (why === undefined) entries.set(step, { step, evidence: `its test at tests-first head ${sha(ready.head)} (testsReady)` });
      else if (passed) entries.set(step, { step, evidence: `no test (${why}); the reviewer passed head ${sha(passed.head)}` });
    }
  }
  if (!entries.size) return own;
  return [...entries.values()].sort((a, b) => Number(a.step) - Number(b.step));
}

/** A PokeCamp worker's own typed tokens.net "higher" needs Lime's approval before merge (Lime 11-30). */
export function netHigherVerdict(tokens: unknown): boolean {
  return tokensNetHigher(tokens);
}

/** A net: higher hold the harness set (netHigherHeld) that the Boss has since cleared: Lime approved it.
 *  No later worker patch or done on the card holds it again. */
export function netHigherApproved(card: { netHigherHeld?: unknown; approvalRequired?: unknown }): boolean {
  return card.netHigherHeld === true && card.approvalRequired !== true;
}

/** True while Lime has not answered an ask made for the token approval: a humanQA entry sent with tokens (tokensAsk),
 *  or the on_approve question (approveAction.q). A worker's later net same or lower patch must not lift the hold then. */
export function tokenApprovalAskOpen(card: { humanQA?: unknown; approveAction?: unknown }): boolean {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  const approve = card.approveAction && typeof card.approveAction === 'object' ? card.approveAction as { q?: unknown } : undefined;
  return qa.some((e) => {
    if (!e || typeof e !== 'object') return false;
    const q = e as { q?: unknown; a?: unknown; dismissedAt?: unknown; tokensAsk?: unknown };
    const answered = typeof q.a === 'string' && q.a.trim().length > 0;
    const forTokens = q.tokensAsk === true || (approve !== undefined && typeof approve.q === 'string' && q.q === approve.q);
    return !answered && !q.dismissedAt && forTokens;
  });
}

/** A game card whose close must show gameplay on video: kind code, from a snip or flagged bugFix at create. Typed data only,
 *  never words in the title or description. */
function needsGameplayVideo(card: Raw, b: Raw): boolean {
  const project = b.project ?? card.project;
  if (typeof project !== 'string' || !GAME_VIDEO_PROJECTS.has(project)) return false;
  if ((b.kind ?? card.kind) !== 'code') return false;
  const snipOrigin = [card.id, card.followUpOf].some((v) => typeof v === 'string' && SNIP_ID.test(v))
    || (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && a.kind === 'snip'));
  const bugFix = b.bugFix ?? card.bugFix;
  // A snip that asks for new content is not a fix: bugFix false (typed, set by the Boss) lifts the snip-origin gate.
  return bugFix === true || (snipOrigin && bugFix !== false);
}

/** The one close gate for a fix card (card 930): its symptom check, then the gameplay video a game project needs; one refusal names both. */
export function fixCloseError(id: string, card: Raw, b: Raw, exists: (path: string) => boolean): FixCloseError | undefined {
  const symptom = symptomCloseError(id, card, b);
  const video = videoCloseError(id, card, b, exists);
  if (symptom) return video ? { kind: symptom.kind, reason: `${symptom.reason} Also: ${video}` } : symptom;
  return video ? { kind: 'video', reason: video } : undefined;
}

export const fileOnDisk = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

/** Why a close of a card that needs gameplay video lacks its typed evidence, or undefined. The patch's own typed field is
 *  judged first (a bad one is named); then what the card already holds; then a video-kind attachment. */
function videoCloseError(id: string, card: Raw, b: Raw, exists: (path: string) => boolean): string | undefined {
  if (!needsGameplayVideo(card, b)) return undefined;
  // Each typed value is judged on its own: one valid value passes the gate whatever the other holds.
  if (b.videoEvidence !== undefined && videoEvidenceError(b.videoEvidence, exists) === undefined) return undefined;
  if (b.noVideoReason !== undefined && noVideoReasonError(b.noVideoReason) === undefined) return undefined;
  if (card.videoEvidence !== undefined && videoEvidenceError(card.videoEvidence, exists) === undefined) return undefined;
  if (card.noVideoReason !== undefined && noVideoReasonError(card.noVideoReason) === undefined) return undefined;
  if (Array.isArray(card.attachments) && card.attachments.some((a) => isRaw(a) && a.kind === 'video')) return undefined;
  // Nothing passes: name the wrong value the patch sent (videoEvidence first), else the general refusal.
  const wrong = b.videoEvidence !== undefined ? videoEvidenceError(b.videoEvidence, exists)
    : b.noVideoReason !== undefined ? noVideoReasonError(b.noVideoReason) : undefined;
  if (wrong) return `card ${id} cannot be closed: ${wrong}`;
  return VIDEO_REFUSAL(id, String(b.project ?? card.project));
}

/** The steps a card's testsReady.uncovered leaves open, as text for the refusal, or null when none is open. A list
 *  (card 2005) is open per entry; a legacy string filed before the list form keeps its old rule: "none" or nothing
 *  means no step is open. */
function uncoveredSteps(v: unknown): string | null {
  if (Array.isArray(v)) return v.length ? v.map((e: Raw) => `step ${e.step}: ${e.why}`).join('; ') : null;
  if (typeof v !== 'string') return null;
  const steps = v.trim();
  return !steps || NO_UNCOVERED.test(steps) ? null : steps;
}

/** A card id as a whole token: not a prefix or part of a longer id or number. */
const wholeToken = (s: string): RegExp => new RegExp(`(?<![\\w-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
/** The numeric counter of a canonical card id (task-<14-digit time>-<counter>), e.g. "1973". */
const CARD_COUNTER = /^task-\d{14}-(\d+)$/;

/** Whether a follow-up card names the card id: it depends on it, lists it as related, or names it in its
 *  title, description or brief by full id, or by its numeric counter (e.g. "card 1973") in title or description. */
function namesCard(c: Raw, id: string): boolean {
  if (Array.isArray(c.dependsOn) && c.dependsOn.includes(id)) return true;
  if (Array.isArray(c.related) && c.related.includes(id)) return true;
  const full = wholeToken(id);
  const shown = [c.title, c.description, c.brief].filter((v): v is string => typeof v === 'string');
  if (shown.some((t) => full.test(t))) return true;
  const counter = CARD_COUNTER.exec(id)?.[1];
  return counter !== undefined && [c.title, c.description].some((t) => typeof t === 'string' && wholeToken(counter).test(t));
}

/** Why a coverage entry's follow-up card does not hold: it does not exist, or it does not name card `id`. */
export const followUpError = (cards: readonly Raw[], id: string) => (cardId: string): string | undefined => {
  const c = cards.find((x) => x.id === cardId);
  if (!c || cardId === id) return `follow-up card ${cardId} does not exist`;
  return namesCard(c, id) ? undefined : `follow-up card ${cardId} does not name ${id} (dependsOn, related, or its id in title, description or brief)`;
};

/** Why a done patch cannot close over its tests-first handoff's uncovered steps, or undefined when closing is fine.
 *  A follow-up card alone no longer closes it (card 2409): the typed coverage must cover every step, a handed-off
 *  step as {step, card, outOfScope}. */
export function uncoveredRefusal(card: Raw, b: Raw, cards: Raw[]): string | undefined {
  if (b.merge === false || card.merge === false) return undefined;
  const ready = card.testsReady;
  if (!isRaw(ready)) return undefined;
  const steps = uncoveredSteps(ready.uncovered);
  if (!steps) return undefined;
  const id = String(card.id);
  const cov = b.coverage ?? card.coverage;
  const e = cov === undefined ? 'no coverage given' : coverageError(cov, ...stepsFor(cardSteps(withPatchSteps(card, b))), followUpError(cards, id));
  return e ? `${UNCOVERED_REFUSAL(steps, id, stepList(card, b))}. Coverage: ${e}` : undefined;
}

/** A shelved card must never wake its assignee, so todo/doing waits until the shelf mark is cleared. */
export const BACKLOG_QUOTE_REFUSAL = 'only Lime shelves a card: backloggedAt needs backlogQuote, the exact text of Lime\'s answer on that card (its humanQA) saying backlog; a new card has no answer yet, so create it now and shelve it once Lime says backlog';
/** A backlog proposal cannot be turned into a shelved card by the Boss. */
export const BACKLOG_PROPOSAL_REFUSAL = 'that proposal asks for the Backlog, and only Lime shelves a card: ask Lime on the ASK ME card whether to backlog it, create the card now with that ask, and patch backloggedAt with backlogQuote (his exact answer) once he says backlog';
export const BACKLOG_REFUSAL = 'this card is in the Backlog, so it cannot be moved to todo/doing; Lime brings it back from the Backlog tab, or the Boss sends "backloggedAt": null (with the new status) when Lime asks';
