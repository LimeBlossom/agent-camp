// HiveManager: pool cards (setPool*, requeue, reclaim, claimPoolTask).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { heldAnswerEntry } from './answerRoute';
import { type PoolCard, doneAwaitsBoss, needsChosenWorker, poolNeeds, poolWorkError } from '../shared/poolCard';
import { type PoolState, planPoolClaim, workerHasBusyCards } from './poolAssignment';
import { takesProject, type WorkerProjects } from '../shared/poolProjects';
import { type TaskLike, isBlockedByDeps } from '../shared/taskDeps';
import { cardSteps } from '../shared/cardSteps';
import { hasOpenAsk } from '../shared/openAsk';
import { isBacklogged } from '../shared/backlog';
import { isDeepStrictEqual } from 'node:util';
import { type WakeMessage, type WakeReason, type WakeTask, dormantWakeReason } from '../shared/dormantWake';
import { readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { cardRepoWork, dirtyPaths, type CardRepoWork } from './cardRepoWork';
import { mergeRoster, workerBranchPrefixes } from './harnessFfMergeRepo';
import { hiveScratchRoot } from './workspacePaths';
import { joinNote } from './taskPatch';
import type { CardEngineBlock } from './taskPatchShared';
import { randomBytes } from 'node:crypto';
import { type HiveTask, PARK_RETURN_RESERVE_MS } from './hiveTypes';
import { answeredParker, cardAuthor } from '../shared/settleHandoff';
import { oneLine } from './hiveDocs';
import type { HiveManager } from './hive';
import { claudeMovedSinceSendBack } from './sentBackWork';
import { resendOwner } from './reviewWaitRoute';
import { CLEANUP_RETRY_EVERY_MS } from './cleanupRetry';
import { closeoutWorker, passedReviewSweep, sweepExpectHolds, sweepTaskPatch, type SweepCard } from './stalePassedReview';
import { defaultGit, resolveRepoKind, targetBranch } from './harnessFfMerge';
import type { ReviewPassed } from './reviewPassedMerge';
import { LEDGER_WRITE_FAILED } from './hiveTaskMessages';



export function setPoolOwnerSettled(this: HiveManager, check: (id: string) => true | string): void {
  this.poolOwnerSettled = check;
}



export function setOwnerQuotaBlocked(this: HiveManager, check: (id: string) => boolean): void {
  this.ownerQuotaBlocked = check;
}



export function setAgentOff(this: HiveManager, check: (id: string) => boolean): void {
  this.agentOff = check;
}



export function setCardEngineBlock(this: HiveManager, check: CardEngineBlock): void {
  this.cardEngineBlock = check;
}



export function setPoolWorkerUnavailableSource(this: HiveManager, cb: ((id: string) => boolean) | null): void {
  this.poolWorkerUnavailableSource = cb ?? undefined;
}



/** Pool-owner fencing: `paused` is true while Lime merely pauses or halts the agent (its card is
 *  kept); `fence` stops the agent's live session so a re-queued card has no stale owner. */
export function setPoolOwnerFence(this: HiveManager, source: { paused: (id: string) => boolean; fence: (id: string) => void } | null): void {
  this.poolOwnerPaused = source?.paused;
  this.poolOwnerFence = source?.fence;
}



/** Configured worker capabilities for pool refusals and fallback assignment. */
export function setPoolWorkerConfigSource(this: HiveManager, cb: (id: string) => { projects: WorkerProjects; kinds: readonly string[]; needs?: readonly string[] } | undefined): void {
  this.poolWorkerConfigSource = cb;
}



export function setPoolWorkerNeedsSource(this: HiveManager, cb: (id: string) => readonly string[] | undefined): void {
  this.poolWorkerNeedsSource = cb;
}



export function setPoolWorkerCountSource(this: HiveManager, count: () => number): void {
  this.poolWorkerCountSource = count;
}

/** Called once for each first-time registration of a pool-role agent that is not direct-assign only. */
export function setPoolEnrollSink(this: HiveManager, sink: (id: string, role: string, quiet?: boolean) => void): void {
  this.poolEnrollSink = sink;
}



/** True while a Unity broker run is in flight for the card (card 635): a card carrying a unityBroker wait stays with its owner.
 *  `id` is the owner, or '' for an unassigned card (then the run is found by the card its request was filed for). */
export function setPoolBrokerRunSource(this: HiveManager, cb: ((id: string, cardId: string) => boolean) | null): void {
  this.poolBrokerRun = cb ?? undefined;
}

/** A card waiting on the Unity broker: only a job result clears it, and that result is tied to the owner's run. */
function holdsBrokerWait(t: { unityBroker?: unknown; openBrokerRequest?: unknown }): boolean {
  return (t.unityBroker !== undefined && t.unityBroker !== null) || t.openBrokerRequest === true;
}

/** Fields a release writes to drop a wait no run will clear (card 635). */
const BROKER_WAIT_CLEARED = { unityBroker: undefined, openBrokerRequest: undefined };

function isRestartParkedCard(t: { releasedBy?: unknown; workerWait?: unknown }): boolean {
  return typeof t.releasedBy === 'string' && (t.workerWait as { kind?: unknown } | undefined)?.kind === 'restart';
}

/** True while the harness itself is restarting `id` on its card (rework, checkpoint, model switch): not a reason to re-queue a doing card. */
export function setPoolOwnerRestartSource(this: HiveManager, cb: ((id: string) => boolean) | null): void {
  this.poolOwnerRestarting = cb ?? undefined;
}



export function onPoolLedgerChange(this: HiveManager, schedule: () => void): void {
  this.poolLedgerChanged = schedule;
}



export function isAgentUnavailable(this: HiveManager, agentId: string): boolean {
  if (!agentId) return false;
  const agent = this.registry().agents[agentId];
  if (agent?.onHold === true || agent?.archived === true) return true;
  return this.poolWorkerUnavailableSource?.(agentId) === true;
}



/** Unavailable (held, archived, pool-unavailable) or switched off (nothing can launch it, e.g. an SDK worker out of credit). */
export function isAgentUnavailableOrOff(this: HiveManager, agentId: string): boolean {
  return this.isAgentUnavailable(agentId) || this.agentOff?.(agentId) === true;
}



/** The harness is restarting `agentId` on its own card and the agent is not held or archived: its card stays put. */
export function isPoolOwnerRestarting(this: HiveManager, agentId: string): boolean {
  const agent = this.registry().agents[agentId];
  return this.poolOwnerRestarting?.(agentId) === true && agent?.onHold !== true && agent?.archived !== true;
}



/** `card` is being re-queued and one of `agentIds` has work for it that only their checkout holds
 *  (uncommitted, or commits not on the base): the fields that hold the card for them (reservedFor), so nobody else
 *  starts it on a clean checkout without their fix. The first with work wins; an unreadable repo holds only when
 *  none shows work. An unavailable or switched-off worker holds nothing. */
export function unfinishedWorkHold(this: HiveManager, card: HiveTask, ...agentIds: string[]): { preferredAssignee: string; preferredUntil: string } | undefined {
  let unreadable = '';
  let holder = '';
  for (const id of new Set(agentIds.filter(Boolean))) {
    const work = checkoutWork.call(this, card, id);
    if (work === 'work') { holder = id; break; }
    if (work === 'unreadable') unreadable ||= id;
  }
  holder ||= unreadable;
  if (!holder) return;
  return { preferredAssignee: holder, preferredUntil: new Date(Date.now() + PARK_RETURN_RESERVE_MS).toISOString() };
}

function checkoutWork(this: HiveManager, card: HiveTask, agentId: string): 'work' | 'unreadable' | undefined {
  const root = this.root();
  const agents = this.registry().agents;
  const agent = agents[agentId];
  if (!root || !agent || this.isAgentUnavailableOrOff(agentId)) return;
  const own = `${join(hiveScratchRoot(), agentId)}${sep}`;
  const prefixes = workerBranchPrefixes(agentId, mergeRoster(agents));
  const theirs = (w: CardRepoWork): boolean => !!w.worktree?.startsWith(own) || prefixes.includes(w.branch.split('/')[0].toLowerCase());
  try {
    const dirs = [agent.cwd, ...(agent.extraDirs ?? [])].filter((d): d is string => !!d);
    return cardRepoWork(root, card.id, dirs, repoGit, dirtyPaths).some(theirs) ? 'work' : undefined;
  } catch (e) {
    // An unreadable repo never reads as "no work".
    this.appendLog({ kind: 'pool-work-unreadable', id: card.id, for: agentId, error: oneLine(String(e), 300) });
    return 'unreadable';
  }
}

const repoGit = (cwd: string, args: string[]): { ok: boolean; out: string } => {
  const r = defaultGit(cwd, args);
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}`.trim() };
};



/** A card that needs a chosen worker stays put; any other pool card is off its worker when that worker is busy or unavailable. */
export function isPoolCardOffItsWorker(this: HiveManager, card: HiveTask, ledger: HiveTask[]): boolean {
  if (needsChosenWorker(card as PoolCard)) return false;
  const assignee = card.assignee ?? '';
  // A card holding its worker's ready head keeps that worker (card 789).
  if (card.testsReady?.head && !this.registry().agents[assignee]?.archived) return false;
  if (card.sendBacks && this.hasStartedOnSendBack(card)) return false;
  // A live session started on this very card owns it; a re-queue would strip the assignee mid-work.
  if (assignee && this.isLive(assignee) && this.sessionCardOf(assignee) === card.id) return false;
  return this.isPoolAssigneeNotFree(assignee, card.id, ledger);
}



/** The worker is mid-rework on a sent-back card (card 3105): it has a live session, or its branch moved past the
 *  head that was sent back. A re-queue would clear the assignee and refuse its done as "not your card". */
export function hasStartedOnSendBack(this: HiveManager, card: HiveTask): boolean {
  if (this.isLive(card.assignee ?? '') && !workerHasBusyCards(card.assignee ?? '', this.readLedger() as HiveTask[] ?? [], (a, c) => this.doneHeld(a, c), true, (c) => this.heldOff(c), card.id)) return true;
  const sent = card.sentBackHead?.head;
  const head = sent ? this.cardWorkHead(card) : undefined;
  return !!head && (head !== sent || claudeMovedSinceSendBack(card));
}



export function isPoolAssigneeNotFree(this: HiveManager, agentId: string, cardId: string, ledger: HiveTask[]): boolean {
  return (this.isLive(agentId) && workerHasBusyCards(agentId, ledger, (a, c) => this.doneHeld(a, c), true, (c) => this.heldOff(c), cardId)) || this.isAgentUnavailableOrOff(agentId);
}



/** A park that ended in this write gives the card back to the worker who parked it. A parker on another card has it
 *  held for a while (preferredUntil), then the pool may have it; a held, archived or switched-off one holds nothing.
 *  Every writer that lifts a park goes through here. `starts` are the cards to start once the write is stored. */
export function returnAnsweredParks(this: HiveManager, current: unknown[], merged: HiveTask[], now: string): { cards: HiveTask[]; starts: Array<[string, string]> } {
  const parked = new Set((current as Array<HiveTask | null>).filter((c) => c?.workerWait).map((c) => c!.id));
  const cards = merged.slice();
  const starts: Array<[string, string]> = [];
  cards.forEach((card, i) => {
    if (!card || !parked.has(card.id)) return;
    const parker = answeredParker(card);
    if (!parker || !this.registry().agents[parker] || this.isAgentUnavailableOrOff(parker)) return;
    // Reads `cards`, so a second park ending in the same write sees the first one already back.
    if (workerHasBusyCards(parker, cards as PoolCard[], (a, c) => this.doneHeld(a, c), this.isLive(parker), (c) => this.heldOff(c), card.id)) {
      const preferredUntil = new Date(Date.parse(now) + PARK_RETURN_RESERVE_MS).toISOString();
      cards[i] = { ...card, preferredAssignee: parker, preferredUntil };
      this.appendLog({ kind: 'park-held', id: card.id, for: parker, until: preferredUntil });
      return;
    }
    cards[i] = { ...card, assignee: parker, releasedBy: undefined, preferredUntil: undefined } as HiveTask;
    this.appendLog({ kind: 'park-returned', id: card.id, to: parker });
    if (!isBacklogged(card) && !card.supersededBy) starts.push([card.id, parker]);
  });
  return { cards, starts };
}



/** The fields of every re-queue, requeuePoolCard's and the sweep's, with the hold for the `workers`' unfinished work
 *  built in: no re-queue can forget it. A deliberate release writes the ledger itself. */
function requeuedFields(this: HiveManager, card: HiveTask, ...workers: string[]) {
  return {
    status: 'todo' as const,
    assignee: '',
    claimId: undefined,
    claimedAt: undefined,
    claimStartedAt: undefined,
    heldAnswer: undefined,
    // A passed review no longer holds once the card re-queues, and it makes poolWorkError ask for manual assignment (card 3965).
    reviewPassed: undefined,
    ...BROKER_WAIT_CLEARED,
    ...unfinishedWorkHold.call(this, card, ...workers)
  };
}

export function requeuePoolCard(this: HiveManager, cardId: string, note: string, extra: Partial<HiveTask> = {}, refused?: (why: string) => void): boolean {
  const refuse = (why: string): false => { refused?.(why); return false; };
  const ledger = this.readLedger();
  if (!ledger) return refuse('tasks.json could not be read; send it again in a minute');
  const tasks = ledger as HiveTask[];
  const idx = tasks.findIndex((t) => t?.id === cardId);
  if (idx < 0) return refuse('the ledger changed under the re-queue; send it again');
  const before = tasks[idx];
  if (before.assignment !== 'pool' || before.status === 'done') return refuse(`${cardId} is not an open pool card`);
  // Card 635: the owner's Unity run for this card is still in flight, so the card stays with it.
  if (holdsBrokerWait(before) && before.assignee && this.poolBrokerRun?.(before.assignee, before.id) === true) return refuse(`${before.assignee}'s Unity run for ${cardId} is still in flight; send it again when it ends`);
  const baseNotes = (extra as { notes?: unknown }).notes !== undefined ? (extra as { notes?: unknown }).notes : (before as { notes?: unknown }).notes;
  const notes = note ? (joinNote(baseNotes, note) ?? baseNotes) : (baseNotes ?? '');
  // The Boss's rework of a card nobody holds names requeuedFrom. Its author can be another worker, traced by
  // handedOff.by or releasedBy (card 3523), else the done under review or the branch namespace: each is checked.
  const requeued = requeuedFields.call(this, before, extra.requeuedFrom ?? '', cardAuthor(before), resendOwner(this, before));
  const nextCard = {
    ...before,
    ...extra,
    ...requeued,
    // A re-queued card is ordinary work again: a review wait left on it pins it in the Review column.
    // requeuePoolCard only: the sweep skips a card whose done awaits review (doneAwaitsBoss).
    review: undefined,
    // A reservation the caller sets (a gate decline's, longer than the park window) stands.
    ...(extra.preferredUntil ? { preferredAssignee: extra.preferredAssignee, preferredUntil: extra.preferredUntil } : {}),
    ...(notes ? { notes } : {})
  } as HiveTask;
  // The pool never claims such a card, so re-queueing it would leave it unowned in todo for good; the caller keeps it with its worker.
  const workError = poolWorkError(nextCard as PoolCard);
  if (workError) return refuse(workError);
  const next = tasks.slice();
  next[idx] = nextCard;
  return this.writeTasks(next) || refuse(LEDGER_WRITE_FAILED);
}



/** An available worker with the required capabilities and no work already assigned. */
export function fallbackWorkerFor(this: HiveManager, card: HiveTask, ledger: HiveTask[]): string | undefined {
  const needs = poolNeeds(card);
  const kinds = cardSteps(card as never).map((s) => s.kind ?? (typeof card.kind === 'string' ? card.kind : 'code'));
  return [...this.knownPoolWorkers()].sort().find((id) => {
    if (id === card.assignee || this.isAgentUnavailableOrOff(id)) return false;
    const cfg = this.poolWorkerConfigSource?.(id);
    if (!cfg || !takesProject(cfg.projects, card.project as string) || !kinds.every((k) => cfg.kinds.includes(k))) return false;
    return needs.every((need) => cfg.needs?.includes(need)) && !this.busyCardOf(id, card.id, ledger)
      && !ledger.some((c) => c?.status === 'todo' && c.assignee === id && c.id !== card.id);
  });
}



/** Whether the agent's outbox holds an unrouted done for the card (file `...-done-<card>.json`, the id
 *  spelled as finish_card writes a file name). */
export function outboxHoldsDone(agentDir: string, cardId: string): boolean {
  const end = `-done-${cardId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
  try { return readdirSync(join(agentDir, 'outbox')).some((f) => f.endsWith(end)); } catch { return false; }
}

export function doneHeld(this: HiveManager, agentId: string, cardId: string): boolean {
  return outboxHoldsDone(this.agentDir(agentId), cardId);
}

/** `open` cards of `agentId`, split for an offer: Camp may name, start, wake for or pool `cards`; a card whose
 *  done still waits in the outbox for its checks is finished work, in `heldCards`. Read from the outbox on
 *  every call, so a refused or withdrawn done makes its card startable at once.
 *  A card of a project that is off is in neither list: it is not offered and holds no session. */
export function offerCards<T extends { id?: unknown }>(this: HiveManager, agentId: string, open: readonly T[]): { cards: T[]; heldCards?: T[]; awaitingCheck?: true } {
  const heldCards = open.filter((c) => this.doneHeld(agentId, String(c.id)));
  // The base check's card is not in `open` (it waits on the harness), yet its session is the one the checkpoint restarts.
  const waiting = this.awaitsBaseCheck(agentId) ? { awaitingCheck: true as const } : {};
  const on = open.filter((c) => !this.heldOff(c));
  return heldCards.length ? { cards: on.filter((c) => !heldCards.includes(c)), heldCards, ...waiting } : { cards: on, ...waiting };
}

/** Whether a testsReady of `agentId` is still between its base check and the checkpoint that follows it. */
export function awaitsBaseCheck(this: HiveManager, agentId: string): boolean {
  return [...this.baseCheckSessions].some((s) => s.agentId === agentId);
}

/** Why `agentId` is woken for its own work, or null: dormantWakeReason without the cards whose done is held.
 *  Every main-process wake decision for a worker's own cards asks this; it says nothing about whether the
 *  worker is free for other work. */
export function ownWorkReason(this: HiveManager, agentId: string, tasks: readonly unknown[], inbox: readonly WakeMessage[]): WakeReason | null {
  const off = new Set(this.heldOffCards(agentId).map((c) => String(c.id)));
  return dormantWakeReason(agentId, tasks as readonly WakeTask[], this.wakingInbox(agentId, inbox as ReturnType<HiveManager['inbox']>), (id) => off.has(id) || this.doneHeld(agentId, id));
}

/** Re-queue pool cards whose assignee is unavailable (doing cards of onHold/quota-held/paused
 *  owners, keeping branch; heldAnswer or todo pool cards of busy or unavailable assignees). A card whose done
 *  awaits the Boss (a merged done awaiting its close included) stays on its assignee (card 2428). */
export function reclaimUnavailablePoolCards(this: HiveManager): string[] {
  this.requeueReviewCards();
  const before = this.readLedger() as HiveTask[] | null;
  if (!before) return [];
  const reg = this.registry();
  // Card 851: a finished done still in the owner's outbox means the card is not stalled. Route those
  // dones FIRST, then judge every card from the ledger as the drain left it (never a pre-drain copy).
  const routing = new Set<string>();
  for (const t of before) {
    if (t && t.assignment === 'pool' && t.assignee && t.status === 'doing' && !reg.agents[t.assignee]?.isGod
      && this.doneHeld(t.assignee, t.id)) routing.add(t.id);
  }
  const guard = this as { reclaimRouting?: boolean };
  const root = this.root();
  if (routing.size && root && !guard.reclaimRouting) {
    guard.reclaimRouting = true;
    try { this.drainOutboxes(join(root, 'agents')); } catch { /* the next pass retries */ } finally { guard.reclaimRouting = false; }
  }
  const ledger = routing.size ? this.readLedger() : before;
  if (!ledger) return [];
  const tasks = ledger as HiveTask[];
  const released: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const fenced = new Set<string>();
  const reassigned: Array<{ id: string; to: string }> = [];
  const cleared: string[] = [];
  // Only the fields reclaim changes, per card; applied onto the fresh ledger at write time.
  const patches = new Map<string, { fields: Record<string, unknown>; note: string }>();
  const next = tasks.slice();
  for (let i = 0; i < next.length; i++) {
    const t = next[i];
    // Card 635 sweep: an unowned todo pool card with a Unity wait and no run in flight can never be claimed; clear it.
    // A restart-parked card (released by its owner, waiting on its run) keeps its wait.
    if (t && t.assignment === 'pool' && !t.assignee && t.status === 'todo' && holdsBrokerWait(t) && !isRestartParkedCard(t) && this.poolBrokerRun?.('', t.id) !== true) {
      const fields = { ...BROKER_WAIT_CLEARED };
      next[i] = { ...t, ...fields } as HiveTask;
      patches.set(t.id, { fields, note: '' });
      cleared.push(t.id);
      logs.push({ kind: 'pool-broker-wait-cleared', id: t.id, source: 'sweep' });
      continue;
    }
    if (!t || t.assignment !== 'pool' || !t.assignee || t.status === 'done' || isBacklogged(t) || doneAwaitsBoss(t)) continue;
    if (reg.agents[t.assignee]?.isGod) continue;
    // A card holding its worker's ready head keeps that worker (card 789): a re-queue would refuse its finish as "not your card".
    // A doing card on an unavailable owner is still reclaimed (fenced) below.
    if (t.status !== 'doing' && t.testsReady?.head && !reg.agents[t.assignee]?.archived) continue;
    // Its done was routed (or a gate still holds it) on this pass: the card stays with its owner; the next pass re-judges it.
    if (routing.has(t.id) || this.doneHeld(t.assignee, t.id)) continue;
    // Held as it is: same status, assignee and branch until its project is on again.
    if (this.heldOff(t)) continue;
    let note = '';
    let source = '';
    if (t.status === 'todo' && !t.heldAnswer && needsChosenWorker(t as PoolCard) && this.isAgentUnavailableOrOff(t.assignee)
      && !isBlockedByDeps(t as TaskLike, tasks as TaskLike[])) {
      const fallback = this.fallbackWorkerFor(t, next as HiveTask[]);
      if (fallback) {
        const line = `reassigned: ${t.assignee} unavailable, role card kept off the pool; ${fallback} takes it`;
        const fields = { assignee: fallback, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined };
        next[i] = { ...t, ...fields } as HiveTask;
        patches.set(t.id, { fields, note: line });
        logs.push({ kind: 'pool-reassign', id: t.id, from: t.assignee, to: fallback });
        reassigned.push({ id: t.id, to: fallback });
      }
      continue;
    }
    if (t.status === 'doing' && this.isAgentUnavailableOrOff(t.assignee)) {
      // A role card (video/visual step) stays on its owner, unfenced: the pool would refuse it.
      if (needsChosenWorker(t as PoolCard)) continue;
      if (this.isPoolOwnerRestarting(t.assignee)) continue;
      if (holdsBrokerWait(t) && this.poolBrokerRun?.(t.assignee, t.id) === true) continue;
      // A live owner keeps working on the card unless it is stopped here: Lime merely pausing it
      // keeps the card, and without a fence the old session would race the next claimer.
      if (this.isLive(t.assignee)) {
        if (this.poolOwnerPaused?.(t.assignee) || !this.poolOwnerFence) continue;
        fenced.add(t.assignee);
      }
      const off = !this.isAgentUnavailable(t.assignee);
      note = `re-queued to pool: ${t.assignee} ${off ? 'switched off' : 'unavailable'} while doing`;
      source = off ? 'owner-off' : 'owner-unavailable';
    } else if ((t.heldAnswer ? !hasOpenAsk(t) : t.status === 'todo') && !isBlockedByDeps(t as TaskLike, tasks as TaskLike[]) && this.isPoolCardOffItsWorker(t, tasks)) {
      if (!t.heldAnswer && this.isPoolOwnerRestarting(t.assignee)) continue;
      if (holdsBrokerWait(t) && this.poolBrokerRun?.(t.assignee, t.id) === true) continue;
      if (t.heldAnswer) {
        const latest = heldAnswerEntry(t);
        const qaPart = latest ? `: Q: ${oneLine(latest.q, 300)} | A: ${oneLine(latest.a, 800)}` : '';
        note = `Held answer re-queued to pool (${t.assignee} not free)${qaPart}`;
        source = 'held-answer';
      } else {
        note = `re-queued to pool: ${t.assignee} not free`;
        source = 'todo-unavailable';
      }
    } else {
      continue;
    }
    const fields = requeuedFields.call(this, t, t.assignee);
    next[i] = { ...t, ...fields } as HiveTask;
    patches.set(t.id, { fields, note });
    released.push(t.id);
    logs.push({ kind: 'pool-requeue', id: t.id, from: t.assignee, source });
  }
  if (!released.length && !reassigned.length && !cleared.length) return [];
  const out = tasks.map((c) => {
    const p = c ? patches.get(c.id) : undefined;
    if (!p) return c;
    const notes = p.note ? (joinNote((c as { notes?: unknown }).notes, p.note) ?? (c as { notes?: unknown }).notes) : (c as { notes?: unknown }).notes;
    return { ...c, ...p.fields, notes } as HiveTask;
  });
  if (!this.writeTasks(out)) return [];
  for (const entry of logs) this.appendLog(entry);
  for (const { id, to } of reassigned) this.startFreshIfFree(to, id);
  for (const id of fenced) {
    try { this.poolOwnerFence?.(id); } catch { /* the card is already released; the old owner's patch is refused as not its card */ }
    this.appendLog({ kind: 'pool-owner-fenced', id });
  }
  return released;
}



/** Publish the owner before the ordinary dormant wake can see this card. */
export function claimPoolTask(this: HiveManager, expected: HiveTask, assignee: string, state: PoolState): boolean {
  if (this.ledgerBatch || this.closingTimeSource?.()) return false;
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return false;
  const planned = planPoolClaim(ledger, state);
  if (!planned || planned.assignee !== assignee || !isDeepStrictEqual(planned.card, expected)) return false;
  const claimId = randomBytes(16).toString('hex');
  const claimedAt = new Date().toISOString();
  // A small-lane batch (card 2195) is claimed whole: every card of it goes to the same worker in one write.
  const members = new Set<unknown>(planned.batch);
  const claim = { ...planned.card, assignee, claimId, claimedAt };
  try {
    return this.writeTasks(ledger.map((card) => card === planned.card ? claim : members.has(card) ? { ...card, assignee, claimId, claimedAt } : card));
  } catch {
    // A diagnostic can fail after the atomic rename. Recover by claim identity.
    return (this.readLedger() as HiveTask[] | null)?.some((card) =>
      card.id === claim.id && card.assignee === assignee && card.claimId === claimId) ?? false;
  }
}


/** Card 5567: a waiting pool card holding a passed review is never claimed. Before the pool plans, close the ones whose
 *  commits already landed for the card's last step (one compare-and-set write, then the worktree closeout from the
 *  card's passedReviewCloseout marker) and clear the rest back into the pool. A git error leaves a card for the next pass. */
export async function settleStalePassedReviews(this: HiveManager): Promise<void> {
    if (this.ledgerBatch) return;
    const gitCmd = this.ffMergeDeps?.git ?? defaultGit;
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!ledger) return;
    const sweep = passedReviewSweep(ledger, gitCmd, {
      targetFor: (card) => this.passedReviewTarget(card),
      knownPoolWorkers: () => this.knownPoolWorkers(),
      isOff: (id) => this.isAgentUnavailableOrOff(id),
      isArchived: (id) => this.registry().agents[id]?.archived === true,
      isBusy: (id, cardId) => workerHasBusyCards(id, ledger, (a, c) => this.doneHeld(a, c), this.isLive(id), (c) => this.heldOff(c), cardId)
    });
    // Each card goes through patchTask (doneAt, workerWait, dependents, spawned cards, open review cards), each
    // after a compare-and-set check against the card the sweep classified; the check and write share one tick.
    for (const s of sweep) {
      const card = this.cardRecord(s.id) as SweepCard | null;
      if (!card || !sweepExpectHolds(card, s.expect)) {
        this.appendLog({ kind: 'passed-review-sweep-skipped', id: s.id, reason: 'the card changed after the sweep read it' });
        continue;
      }
      const patch = sweepTaskPatch(card, s.patch) as Partial<Omit<HiveTask, 'id'>>;
      if (s.patch.status === 'done') {
        const outcome = this.closeTask(s.id, patch);
        if (outcome === 'refused') {
          this.appendLog({ kind: 'passed-review-sweep-skipped', id: s.id, reason: 'the ledger refused the patch' });
          continue;
        }
        this.appendLog({ kind: outcome === 'held' ? 'passed-review-landed-held' : 'passed-review-landed', id: s.id, verdict: s.verdict });
        continue;
      }
      if (!this.patchTask(s.id, patch)) {
        this.appendLog({ kind: 'passed-review-sweep-skipped', id: s.id, reason: 'the ledger refused the patch' });
        continue;
      }
      const kind = s.start ? 'passed-review-returned' : s.verdict === 'gone' ? 'passed-review-gone' : 'passed-review-cleared';
      this.appendLog({ kind, id: s.id, verdict: s.verdict, ...(s.start ? { to: s.start } : {}), ...(s.patch.preferredAssignee ? { preferredAssignee: s.patch.preferredAssignee } : {}) });
      if (s.start) this.startOrRequeueTodoCard(s.id, s.start);
    }
    this.settlePassedReviewCloseouts(gitCmd);
    await this.appends.flush();
  }



/** The repo and integration branch a card merges into now; a card of no known repo kind keeps its reviewed ones. */
export function passedReviewTarget(this: HiveManager, card: SweepCard): { repo: string; target: string } {
    const deps = this.ffRepoDeps();
    const kind = resolveRepoKind(card as never, '', null, deps?.repos);
    const repo = kind ? deps?.repos?.[kind] : undefined;
    const target = kind ? targetBranch(kind, deps?.bases) : '';
    if (kind && repo) return target ? { repo, target } : { repo: '', target: '' };
    // Only a card of no project keeps its reviewed repo, and only while that repo is still a live merge repo.
    const rp = (card.reviewPassed ?? {}) as Partial<ReviewPassed>;
    const project = typeof (card as { project?: unknown }).project === 'string' ? String((card as { project?: unknown }).project).trim() : '';
    const live = Object.values(deps?.repos ?? {}).filter((r): r is string => typeof r === 'string' && !!r);
    if (!project && typeof rp.repo === 'string' && live.includes(rp.repo)) return { repo: rp.repo, target: typeof rp.target === 'string' ? rp.target : '' };
    return { repo: '', target: '' };
  }



/** Each done card's passedReviewCloseout marker: remove its landed worktree and branch, then drop the marker once removed. A kept one is tried again
 *  after CLEANUP_RETRY_EVERY_MS, since each try runs git over the whole worktree. */
export function settlePassedReviewCloseouts(this: HiveManager, gitCmd: typeof defaultGit): void {
    const marked = ((this.readLedger() as HiveTask[] | null) ?? []).filter((c) => c?.status === 'done' && !!c.passedReviewCloseout);
    const now = Date.now();
    for (const card of marked) {
      if (now - (this.keptCloseoutAt.get(card.id) ?? 0) < CLEANUP_RETRY_EVERY_MS) continue;
      const m = card.passedReviewCloseout!;
      const cleanup = this.closeoutNow({ ...m, source: m.head, review: false, picked: true, callerRetries: true, workerId: closeoutWorker(m.worktree) }, 'passed-review-closeout', card.id);
      if (cleanup.removed) {
        // The closeout confirmed every commit of the branch is in the target by patch id.
        try { gitCmd(m.repo, ['branch', '-D', m.branch]); } catch { /* a leftover branch is harmless */ }
      } else {
        this.keptCloseoutAt.set(card.id, now);
        this.appendLog({ kind: 'passed-review-closeout-kept', id: card.id, worktree: m.worktree, reason: cleanup.reason });
      }
      // Keep the marker while the branch is still there, so a later pass retries the closeout. A disabled cleanup
      // never removes anything, so its marker is dropped rather than retried forever.
      if (cleanup.removed || cleanup.disabled) this.patchTask(card.id, { passedReviewCloseout: undefined } as Partial<Omit<HiveTask, 'id'>>);
    }
  }