// HiveManager: model-run ledger (pty model runs).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { type CardFocus, addFocusSegment, backfillFocus } from '../shared/focusedTime';
import { type CardModelRun, closeAgentOpenRuns, closeSessionRuns, openSessionRun, recordModelRun } from '../shared/cardModels';
import { type MergeLink, findingIdsForCard, holdsMergeLink, judgedFindingIds, mergeLinkPatch, mergesOf, owedFindings, owedFindingsOf, owedVerdictFindings, ownedFindingLines, verdictsOwedLine, withOwedFindings } from './reviewVerdicts';
import { type StepsCard, currentStep } from '../shared/cardSteps';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { planTaskMessage } from './taskPatch';
import { FOCUS_BACKFILL_TAIL_BYTES, type HiveMessage, type HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';
import type { MergeNotice } from './hiveTypes';
import { dropSentBackWork } from './sentBackWork';
import { needsNoCommit } from './mergeReview';
import { cardOwner, handedOffInRun } from '../shared/settleHandoff';


/** Registers who hears of a landed merge (notifyMerged) and who is asked to review one (postMergeCloseout).
 *  `before` is the target tip just before the merge, when the merge path recorded it. */
export function setMergeListener(this: HiveManager, fn?: (m: MergeNotice) => void): void { this.mergeListener = fn; }
export function setMergeReviewListener(this: HiveManager, fn?: (m: MergeNotice) => void): void { this.mergeReviewListener = fn; }

/** Hands a merge Camp landed on a base branch to the merge listener, once per head. Called where the merge happens,
 *  so no close or cleanup path can skip it. The post-merge review is a separate hook, asked for by postMergeCloseout. */
export function notifyMerged(this: HiveManager, m: MergeNotice): void {
  const key = `${m.repo}\0${m.target}\0${m.head}`;
  if (!this.mergeListener || this.notifiedMerges.has(key)) return;
  this.notifiedMerges.add(key);
  try { this.mergeListener({ repo: m.repo, branch: m.branch, target: m.target, head: m.head, ...(m.before ? { before: m.before } : {}) }); } catch { /* a listener never blocks a merge */ }
}



/** The typed merge link: every harness merge path (auto-merge on done, at close, approved merge,
 *  review-passed) lands the merged commit on the card's merges[] so its close can find the review findings. */
/** Records a finished headless wake on the card the agent is working (its doing card), with the step it was on.
 *  The models are what the session ran on; one run row per model. Nothing is written when the agent has no doing card. */
export function recordCardModelRun(this: HiveManager, r: { agentId: string; models: string[]; requestedOnly?: boolean; effort?: string; start: string; end: string }): void {
  try {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const card = ledger.find((t) => t && typeof t === 'object' && t.assignee === r.agentId && t.status === 'doing') ?? handedOffInRun(ledger, r);
    if (!card) return;
    const provider = this.registry().agents[r.agentId]?.provider ?? 'claude';
    let step: number | undefined;
    try { step = currentStep(card as unknown as StepsCard).number; } catch { /* a card with no steps has none */ }
    let models = card.models;
    for (const model of r.models) models = recordModelRun(models, { agent: r.agentId, provider, model, ...(r.effort ? { effort: r.effort } : {}), ...(step ? { step } : {}), start: r.start, end: r.end, ...(r.requestedOnly ? { requestedOnly: true } : {}) });
    // A headless wake is one turn: its whole run is focused time, charged once to the first model.
    const focus = r.models[0] ? this.focusWith(card, { agent: r.agentId, model: r.models[0], effort: r.effort, ms: Date.parse(r.end) - Date.parse(r.start), end: Date.parse(r.end) }) : card.focus;
    this.patchTask(card.id, { models, ...(focus !== card.focus ? { focus } : {}) });
  } catch { /* a missing model record never fails a wake */ }
}



/** A PTY session showed the model it runs on (the inference-confirmed event): opens its run on the agent's doing card,
 *  with the effort the spawn passed and the step the card is on. Safe to call every beat: it does nothing while this session's run for the model is open on the card. */
export function openPtyModelRun(this: HiveManager, r: { agentId: string; sessionId: string; model: string; effort?: string; start: string }): boolean {
  try {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const card = ledger.find((t) => t && typeof t === 'object' && t.assignee === r.agentId && t.status === 'doing');
    if (!card) return false;
    const provider = this.registry().agents[r.agentId]?.provider ?? 'claude';
    let step: number | undefined;
    try { step = currentStep(card as unknown as StepsCard).number; } catch { /* a card with no steps has none */ }
    if ((card.models ?? []).some((m) => m.session === r.sessionId && m.model === r.model.trim() && m.end === m.start)) return true; // already open here
    // A new session, model or card on the same PTY replaces the earlier run: it ends where this one starts, with the
    // calls made since it opened (one session moving between cards splits its calls by card).
    const openOf = (t: HiveTask): boolean => !!t.models?.some((m) => m.agent === r.agentId && m.session && m.end === m.start);
    const calls = ledger.some((t) => t && typeof t === 'object' && openOf(t)) ? this.drainAgentCalls(r.agentId) : undefined;
    for (const t of ledger) {
      if (!t || typeof t !== 'object' || t.id === card.id || !openOf(t)) continue;
      this.patchTask(t.id, { models: closeAgentOpenRuns(t.models, r.agentId, r.start, calls) });
    }
    this.callSessionOfAgent.set(r.agentId, r.sessionId);
    const models = openSessionRun(closeAgentOpenRuns(card.models, r.agentId, r.start, openOf(card) ? calls : undefined), { agent: r.agentId, provider, model: r.model, session: r.sessionId, ...(r.effort ? { effort: r.effort } : {}), ...(step ? { step } : {}), start: r.start, end: r.start });
    this.patchTask(card.id, { models });
    return true;
  } catch { return false; /* a missing model record never fails a session */ }
}



/** One PostToolUse from the agent: counted against the session its open run named. */
export function noteToolCall(this: HiveManager, agentId: string): void {
  const s = this.callSessionOfAgent.get(agentId);
  if (s) this.sessionCalls.set(s, (this.sessionCalls.get(s) ?? 0) + 1);
}



/** The calls counted for the agent's current session since its run opened, reset to zero for the run that follows. */
export function drainAgentCalls(this: HiveManager, agentId: string): number | undefined {
  const s = this.callSessionOfAgent.get(agentId);
  const n = s ? this.sessionCalls.get(s) : undefined;
  if (s) this.sessionCalls.delete(s);
  return n;
}



export function takeSessionCalls(this: HiveManager, sessionId: string): number | undefined {
  const n = this.sessionCalls.get(sessionId);
  this.sessionCalls.delete(sessionId);
  for (const [agent, s] of this.callSessionOfAgent) if (s === sessionId) this.callSessionOfAgent.delete(agent);
  return n;
}



/** The card's focus with one more turn added, stamped with the card's current step and its difficulty. */
export function focusWith(this: HiveManager, card: HiveTask, seg: { agent: string; model: string; effort?: string; ms: number; end?: number }): CardFocus | undefined {
  let step: number | undefined;
  let difficulty: string | undefined = typeof card.difficulty === 'string' ? card.difficulty : undefined;
  try {
    const cur = currentStep(card as unknown as StepsCard);
    step = cur.number;
    difficulty = cur.difficulty ?? difficulty;
  } catch { /* a malformed step list has no step */ }
  return addFocusSegment(card.focus, { ...seg, difficulty, step });
}



/** A PTY turn ended (card 2393): its time goes to the card the session was started on (or the card holding the
 *  session's open run), with the model and effort of that run. Nothing is charged when neither is known. */
export function recordFocusedTurn(this: HiveManager, t: { agentId: string; sessionId?: string; start: number; end: number; model?: string; effort?: string }): void {
  try {
    const ms = t.end - t.start;
    if (!(ms > 0)) return;
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const isOpenRun = (m: CardModelRun): boolean => !!t.sessionId && m.session === t.sessionId && m.end === m.start;
    const runCard = ledger.find((c) => c && typeof c === 'object' && c.models?.some(isOpenRun));
    const run = runCard?.models?.filter(isOpenRun).pop();
    const cardId = this.sessionCardOf(t.agentId) ?? runCard?.id;
    const card = cardId ? ledger.find((c) => c?.id === cardId) : undefined;
    if (!card) return;
    const lastOwn = card.models?.filter((m) => m.agent === t.agentId).pop();
    const model = run?.model ?? t.model ?? lastOwn?.model;
    if (!model) return;
    const effort = run ? run.effort : t.effort ?? lastOwn?.effort;
    const focus = this.focusWith(card, { agent: t.agentId, model, effort, ms, end: t.end });
    if (focus !== card.focus) this.patchTask(card.id, { focus });
  } catch { /* focused time never fails a hook */ }
}



/** Fills focused time from log.jsonl turn events (estimated) on open and recently closed cards that have none. */
export function backfillFocusFromLog(this: HiveManager, logText: string, nowMs = Date.now()): number {
  try {
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    const empty = ledger.filter((c) => c && typeof c === 'object' && !c.focus);
    const filled = backfillFocus(logText, empty, nowMs);
    let n = 0;
    for (const [id, focus] of Object.entries(filled)) if (this.patchTask(id, { focus })) n++;
    return n;
  } catch { return 0; }
}



/** Startup backfill (card 2393): the last FOCUS_BACKFILL_TAIL_BYTES of log.jsonl, which cover the recently closed window. */
export function backfillFocusOnStartup(this: HiveManager): number {
  const root = this.root();
  if (!root) return 0;
  let fd: number | undefined;
  try {
    fd = openSync(join(root, 'log.jsonl'), 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, FOCUS_BACKFILL_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8');
    // The first line of a tail read is usually cut mid-row; the backfill skips it as bad JSON.
    return this.backfillFocusFromLog(text);
  } catch { return 0; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}



/** The PTY session ended: its runs, on whichever card holds them, end now. */
export function closePtyModelRun(this: HiveManager, sessionId: string, end: string): void {
  try {
    const calls = this.takeSessionCalls(sessionId);
    const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
    for (const card of ledger) {
      if (!card || typeof card !== 'object' || !card.models?.some((m) => m.session === sessionId)) continue;
      this.patchTask(card.id, { models: closeSessionRuns(card.models, sessionId, end, calls) });
    }
  } catch { /* a missing model record never fails a teardown */ }
}



/** Writes review findings onto a card (card.mergeReview.findings) so the Boss sees the ids it owes a verdict on. */
export function recordOwedFindings(this: HiveManager, cardId: string, findings: ReadonlyArray<{ id: string; text: string }>): void {
  const card = (this.tasks() as { tasks?: HiveTask[] }).tasks?.find((t) => t?.id === cardId) as Record<string, unknown> | undefined;
  if (!card || !findings?.length) return;
  const prior = owedFindingsOf(card);
  const next = withOwedFindings(prior, owedFindings(findings));
  if (next.length === prior.length && next.every((f, i) => f.text === prior[i].text)) return;
  this.patchTask(cardId, { mergeReview: { findings: next } } as Partial<Omit<HiveTask, 'id'>>);
}



/** A post-merge review's findings reach every card whose typed merges name their commit, in the same step that
 *  publishes them. Blocking ones send a card the Boss has not closed back to its worker, once per review (card 2409).
 *  Returns the ids of the cards sent back. */
export function recordLandedFindings(this: HiveManager, fresh: ReadonlyArray<{ id: string; text: string; severity?: string }>): string[] {
  const sentBack: string[] = [];
  if (!fresh.length) return sentBack;
  const root = this.root() ?? undefined;
  for (const c of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
    const card = c as unknown as Record<string, unknown>;
    if (!c || !mergesOf(card).length) continue;
    const ids = new Set(findingIdsForCard(root, card, this.store));
    const mine = fresh.filter((f) => ids.has(f.id));
    if (!mine.length) continue;
    this.recordOwedFindings(c.id, mine);
    // Card 2441: findings on a card under review join its open review card for the reviewer's verdicts.
    for (const rc of this.openReviewCardsOf(c.id)) {
      const have = new Set((rc.reviewOf?.findings ?? []).map((f) => f.id));
      const add = mine.filter((f) => !have.has(f.id));
      if (add.length && rc.reviewOf) this.patchTask(rc.id, { reviewOf: { ...rc.reviewOf, findings: [...rc.reviewOf.findings, ...add] } });
    }
    const blocking = mine.filter((f) => f.severity === 'blocking');
    if (blocking.length && c.status !== 'done' && this.sendBackForLandedFindings(c, blocking)) sentBack.push(c.id);
  }
  return sentBack;
}



/** Blocking findings on a merged card still in review go back to its worker on the same card, with the findings in
 *  its brief, through the same rework path as a pre-merge review; the Boss judges them "fixed" at close. */
export function sendBackForLandedFindings(this: HiveManager, card: HiveTask, blocking: ReadonlyArray<{ id: string; text: string; noCodeChange?: true }>): boolean {
  const worker = cardOwner(card);
  if (!worker && card.assignment !== 'pool') return false;
  const merges = mergesOf(card as unknown as Record<string, unknown>);
  if (merges.length && merges.every((c) => dropSentBackWork(this, 'landed-findings', { cardId: card.id, head: c.sha, dir: c.repo }))) {
    this.appendCardNote(card.id, `merge review findings on a head already sent back: ${blocking.map((f) => `${f.id}: ${f.text}`).join('; ')}`);
    return false;
  }
  const subject = `Rework ${card.id}: blocking merge review findings`;
  const body = `The merge review of this card's merged commit found blocking issue(s). Fix them on this card's branch and hand it back; the Boss judges each "fixed" at close:\n${blocking.map((f) => `${f.id}: ${f.text}`).join('\n')}`;
  const mailed = card.bossExceptions?.length ?? 0;
  const out = this.applyRework('harness', { id: 'merge-review', from: 'harness', to: worker, act: 'request', subject, body, rework: card.id, escalate: false, ...(needsNoCommit(blocking) ? { noCodeChange: true } : {}), timestamp: new Date().toISOString() } as unknown as HiveMessage);
  if (!out.ok) {
    // The merge the findings are on stands for the head.
    this.mailRefusedSendBack(card.id, mailed, merges.at(-1)?.sha ?? '', blocking.map((f) => `${f.id}: ${f.text}`), out.reason);
    return false;
  }
  this.appendLog({ kind: 'review-send-back', id: card.id, assignee: worker, findings: blocking.map((f) => f.id), ...(out.requeued ? { requeued: true } : {}) });
  return true;
}



/** The Boss mail block naming the verdicts a card still owes, or '' when it owes none. */
export function owedMailBlock(this: HiveManager, card: HiveTask | undefined): string {
  const owed = owedVerdictFindings(card ?? {}, judgedFindingIds(this.root() ?? undefined, this.store));
  return owed.length ? "\n" + verdictsOwedLine(owed.map((f) => f.id)) + "\n" + ownedFindingLines(owed) : '';
}



export function recordCardMerge(this: HiveManager, cardId: string, link: MergeLink): void {
  try {
    const ledger = this.ledgerBatch?.tasks ?? this.readLedger() ?? [];
    const card = (ledger as HiveTask[]).find((t) => t?.id === cardId);
    if (card && holdsMergeLink(card as unknown as Record<string, unknown>, link)) return;
    const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: mergeLinkPatch(cardId, link) });
    if (p.ok && p.kind === 'patch') this.patchTask(cardId, p.patch as Partial<Omit<HiveTask, 'id'>>);
  } catch { /* a missing link only means the close cannot see the findings */ }
}
