/** Card 921: append folding and Boss notes; split out of taskPatch.ts, moves only. */

import { artifactNeedFor } from './artifactCard';
import { ROUTE_PENDING } from '../shared/reviewWait';
import { isSmallCard } from '../shared/smallLane';
import { type TestsThen } from '../shared/agentRole';
import { entryLabel, parseModelEntry } from '../shared/modelEntry';
import { secretSlotBackend } from './backendKeys';
import { escalationLine, type EscalationTarget } from '../shared/modelTiers';
import { cardSteps, currentStep } from '../shared/cardSteps';
import { retireSupersededAsks } from '../shared/taskLedger';
import { TEST_FIX_KIND } from './redOnBase';
import { type MergeLink, withMergeLink } from './reviewVerdicts';
import { stripLimeApproval } from '../shared/closeFields';
import { opportunityTag } from './opportunityGate';
import { joinNote, Raw, isRaw, text } from './taskPatchShared';
import { normalizeUncovered, isQAAnswers } from './taskPatchFields';

/** One note line the Boss wrote on a card, typed so the wake prompt never guesses the author from text. */
export interface BossNote { at: string; text: string }

/** How many Boss note lines a card keeps; the wake prompt shows only the newest few. */
export const BOSS_NOTES_KEEP = 4;

/** Copy the plain fields of `b` that `apply` folds in specially. */
function plainFields(b: Raw): Raw {
  const out: Raw = {};
  for (const [k, v] of Object.entries(b)) if (k !== 'id' && k !== 'notesAppend' && k !== 'briefAppend' && k !== 'humanQAAppend' && k !== 'resultsAppend' && k !== 'mergesAppend' && k !== 'keepPriorResult') out[k] = v;
  delete out.escalate;
  delete out.stepDone;
  delete out.waitingOn;
  delete out.bossNotes;
  delete out.pendingGate;
  delete out.triageResolved;
  delete out.designRows;
  delete out.withdrawAsk;
  return out;
}


/** The evidence and kind of a testsReady at `head`. One sent again for the head the card already holds keeps what it leaves out, so the base
 *  check judges it as it did the first time (finish_card sends the whole testsReady anew, and a way out such as nothingToImplement names only itself). */
function testsReadyProof(prior: unknown, next: Raw, head: unknown): Raw {
  const kept = isRaw(prior) && prior.head === head ? prior : {};
  const evidence = typeof next.evidence === 'string' ? next.evidence.trim() : kept.evidence;
  const kind = next.kind ?? kept.kind;
  return { ...(typeof evidence === 'string' ? { evidence } : {}), ...(kind === TEST_FIX_KIND ? { kind: TEST_FIX_KIND } : {}) };
}

export function withAppends(card: Raw, b: Raw, now: string, sender: string, fullHead?: string, target?: (card: Raw) => EscalationTarget | undefined, derivedThen: TestsThen = 'implement', doneAutoBlock = false, bossWrote = false): Raw | string {
  const out = plainFields(b);
  if (isRaw(b.testsReady)) {
    const head = fullHead ?? b.testsReady.head;
    out.testsReady = { branch: b.testsReady.branch, worktree: b.testsReady.worktree, head, then: derivedThen, uncovered: normalizeUncovered(b.testsReady.uncovered), ...testsReadyProof(card.testsReady, b.testsReady, head), ...(b.testsReady.nothingToImplement === true ? { nothingToImplement: true } : {}), declaredAt: now };
  }
  delete out.difficultyReason;
  delete out.effortReason;
  if (out.effort === null) out.effort = undefined;
  delete out.engineQuote;
  delete out.backlogQuote;
  if (out.difficulty === null) out.difficulty = undefined;
  if (b.engine !== undefined) {
    const oldEngine = typeof card.engine === 'string' ? card.engine : null;
    const nextEngine = b.engine === null ? null : (() => {
      const parsed = parseModelEntry(b.engine);
      return parsed.ok ? entryLabel(parsed.entry) : null;
    })();
    out.engine = nextEngine ?? undefined;
    if (nextEngine !== oldEngine) {
      const history = Array.isArray(card.engineHistory) ? card.engineHistory : [];
      const quote = typeof b.engineQuote === 'string' ? b.engineQuote.trim() : '';
      out.engineHistory = [...history, { old: oldEngine, new: nextEngine, who: sender, when: now, quote }];
    }
  }
  if (out.kind === null) out.kind = undefined;
  if (out.lane === null) out.lane = undefined;
  // Stored trimmed, as the check reads it: focusFirst compares with ===. Blank clears.
  if (out.blocksMergesOf !== undefined) out.blocksMergesOf = String(out.blocksMergesOf ?? '').trim() || undefined;
  if (out.reviewPassed === null) out.reviewPassed = undefined;
  if (out.testsReady === null) out.testsReady = undefined;
  if (out.steps === null) out.steps = undefined;
  else if (Array.isArray(out.steps)) out.steps = cardSteps({ steps: out.steps });
  if (typeof out.kindReason === 'string') {
    const trimmed = out.kindReason.trim();
    out.kindReason = trimmed ? trimmed : undefined;
  }
  if ('needs' in out) out.needs = Array.isArray(out.needs) && out.needs.length ? [...new Set(out.needs as string[])] : undefined;
  // Card 964: a description edit that adds an artifact link gives the card the chrome need.
  if (typeof out.description === 'string') {
    const artifactNeeds = artifactNeedFor({ ...card, ...out } as Parameters<typeof artifactNeedFor>[0]);
    if (artifactNeeds) out.needs = artifactNeeds;
  }
  if (out.backloggedAt === null) out.backloggedAt = undefined;
  if (out.deadline === null) out.deadline = undefined;
  // Card 858: no bare review; the router hands these to a reviewer (a parked done) or the pool (a tests handoff) this pass.
  if (doneAutoBlock) {
    out.review = { by: ROUTE_PENDING, cause: 'done-auto-block', requestedAt: now };
  }
  if (isRaw(b.testsReady) && derivedThen === 'handoff') {
    out.review = { by: ROUTE_PENDING, cause: 'tests-ready', head: fullHead ?? String(b.testsReady.head), requestedAt: now };
  }
  if (b.status === 'done') {
    out.review = undefined;
    out.bossTriage = undefined;
    out.unityBroker = undefined;
    out.parkedFrom = undefined;
    out.parkedAt = undefined;
  }
  const getsRealWait = b.humanQAAppend !== undefined
    || text(b.backloggedAt)
    || (Array.isArray(b.dependsOn) && b.dependsOn.length > 0)
    || out.review !== undefined;
  if (getsRealWait && card.bossTriage !== undefined) {
    out.bossTriage = undefined;
  }
  if (out.nickname === null || out.nickname === '') out.nickname = undefined;
  else if (typeof out.nickname === 'string') out.nickname = out.nickname.trim();
  if (b.notesAppend !== undefined) {
    const prior = out.notes !== undefined ? out.notes : card.notes;
    const joined = joinNote(prior, String(b.notesAppend).trim());
    if (joined === undefined) return 'this card\'s notes are not text or a list; ask the Boss to change them';
    out.notes = joined as typeof out.notes;
  }
  // The summary replaces `result` (the declared-run parser reads it). The card's own text moves here, not as a
  // notesAppend, so words like "review pending" in it are never read as the worker declaring a gate.
  const replaced = b.keepPriorResult === true && text(card.result) ? card.result.trim() : '';
  if (replaced && !String(b.result).includes(replaced)) {
    const joined = joinNote(out.notes !== undefined ? out.notes : card.notes, `Result before finish_card:\n${replaced}`);
    if (joined === undefined) return 'this card\'s notes are not text or a list; ask the Boss to change them';
    out.notes = joined as typeof out.notes;
  }
  if (b.briefAppend !== undefined) {
    const prior = out.brief !== undefined ? out.brief : card.brief;
    if (prior !== undefined && prior !== null && typeof prior !== 'string') return 'this card\'s brief is not text; ask the Boss to change them';
    const add = String(b.briefAppend).trim();
    out.brief = prior ? `${prior}\n${add}` : add;
  }
  if (b.humanQAAppend !== undefined) {
    const qa = b.humanQAAppend as Raw;
    const prior = Array.isArray(card.humanQA) ? card.humanQA : [];
    const entry: Raw = { q: qa.q, askedAt: typeof qa.askedAt === 'string' ? qa.askedAt : now, askedBy: sender, ...opportunityTag(qa) };
    if (isQAAnswers(qa.answers)) entry.answers = qa.answers;
    if (isRaw(qa.configChange)) entry.configChange = { diff: String(qa.configChange.diff), base: String(qa.configChange.base), tree: String(qa.configChange.tree), why: String(qa.configChange.why), ...(typeof qa.configChange.digest === 'string' ? { digest: qa.configChange.digest } : {}) };
    if (qa.tokensAsk === true) entry.tokensAsk = true;
    if (Array.isArray(qa.approves)) entry.approves = qa.approves;
    if (secretSlotBackend(qa.secret)) entry.secret = qa.secret;
    // Set here only, never read from the body: a merge, tokens or key ask is no pick, and approveAction clears later.
    if (bossWrote && b.approveAction === undefined && !entry.tokensAsk && !entry.secret) entry.owedAsk = true;
    out.humanQA = retireSupersededAsks({ humanQA: [...prior, entry] }, now).card.humanQA;
  }
  if (isRaw(b.mergesAppend)) {
    const m = b.mergesAppend;
    out.merges = withMergeLink(Array.isArray(card.merges) ? card.merges as MergeLink[] : [], { sha: String(m.sha), repo: String(m.repo), target: String(m.target), ...(m.source ? { source: String(m.source) } : {}) });
  }
  if (isRaw(b.resultsAppend)) {
    const prior = Array.isArray(card.results) ? card.results : [];
    out.results = [...prior, { text: String(b.resultsAppend.text), label: b.resultsAppend.label, at: now, ...opportunityTag(b.resultsAppend) }];
  }
  if (b.approveAction === null || b.merge === false) out.approveAction = undefined;
  else if (isRaw(b.approveAction) && isRaw(b.humanQAAppend)) {
    const qa = b.humanQAAppend;
    // The snapshot is the tokens this ask shows Lime: the card's tokens once this patch lands (limeApproval never rides along).
    const tokensShown = stripLimeApproval(b.tokens !== undefined ? b.tokens : card.tokens);
    out.approveAction = { ...b.approveAction, q: qa.q, askedAt: typeof qa.askedAt === 'string' ? qa.askedAt : now, tokensAtAsk: tokensShown ?? null };
  }
  if (b.difficulty !== undefined && b.difficulty !== card.difficulty) {
    const history = Array.isArray(card.difficultyHistory) ? card.difficultyHistory : [];
    out.difficultyHistory = [...history, { old: card.difficulty ?? null, new: b.difficulty ?? null, who: sender, when: now, reason: typeof b.difficultyReason === 'string' ? b.difficultyReason : '' }];
    // A difficulty change re-decides the walk, so an escalation on the card ends with it.
    if (card.escalation) out.escalation = null;
  }
  if (b.effort !== undefined && (b.effort ?? null) !== (card.effort ?? null)) {
    const history = Array.isArray(card.effortHistory) ? card.effortHistory : [];
    out.effortHistory = [...history, { old: card.effort ?? null, new: b.effort, who: sender, when: now, reason: typeof b.effortReason === 'string' ? b.effortReason : '' }];
  }
  if ((b.status === 'todo' || b.status === 'doing') && card.status === 'done') {
    out.sendBacks = (typeof card.sendBacks === 'number' ? card.sendBacks : 0) + 1;
    const why = typeof b.notesAppend === 'string' && b.notesAppend.trim() ? b.notesAppend.trim() : `reopened by ${sender}`;
    out.sendBackHistory = [...(Array.isArray(card.sendBackHistory) ? card.sendBackHistory : []), { answer: why, when: now }];
    if (card.heldAsk) out.heldAsk = undefined;
    // A send-back ends the escalation of the round it sends back; an escalate below sets a new one.
    if (card.escalation) out.escalation = null;
  }
  if (isRaw(b.escalate)) {
    const reason = String(b.escalate.reason).trim();
    const to = target?.(card);
    out.escalation = { reason, by: sender, at: now, step: currentStep(card).number, ...(to ? { tier: to.tier, ...(to.from ? { from: to.from } : {}) } : {}) };
    // A small card that turns out bigger goes back to the normal pipeline (card 2195); only this card changes.
    if (isSmallCard(card)) out.lane = undefined;
    out.escalationHistory = [...(Array.isArray(card.escalationHistory) ? card.escalationHistory : []), { who: sender, when: now, reason }];
    const prior = out.notes !== undefined ? out.notes : card.notes;
    const line = to ? escalationLine(sender, reason, to) : `escalated to top by ${sender}: ${reason}`;
    const joined = joinNote(prior, line);
    if (joined !== undefined) out.notes = joined as typeof out.notes;
  }
  out.updatedAt = now;
  return out;
}

