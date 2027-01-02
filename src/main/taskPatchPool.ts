/** Card 921: pool rules, red-on-base reopen and park planning; split out of taskPatch.ts, moves only. */

import { campToolCall, type CampToolEngine } from '../shared/campToolCall';
import { isPinCard } from '../shared/smallLane';
import { isCoverageCard, type StepsCard } from '../shared/cardSteps';
import { headOnBranch, git as approvedGit } from './approvedMerge';
import { TEST_FIX_KIND, type RedOnBaseResult } from './redOnBase';
import { askCostKey } from './askCost';
import { isMergeAskText } from './limeFailedAsk';
import { cardOwner, handedOffWait, settleHandoff, sharedClaimIds } from '../shared/settleHandoff';
import { needsChosenWorker, poolRefusalFix, poolWorkError, type PoolCard, type WorkerNeedsLookup } from '../shared/poolCard';
import { computeWaitingOn, planWorkerWait, releaseWorkerWaitsPlan, workerWaitOf } from '../shared/waitingOn';
import { joinNote, Raw, TaskMessageInput, isRaw, text } from './taskPatchShared';


export const NO_POOL_WORKERS_REFUSAL = 'no pool workers are configured (poolAssignment.workers is empty), so no worker would claim a pool card; name an assignee instead, or ask Lime to add pool workers';

/** Whether a worker is settled enough to lose an unstarted card: true, or the blocker in words (card 1864). */
export type PoolOwnerCheck = (id: string) => true | string;

/** The refusal for assigning a card to an agent nothing can launch; it names the pool as the route. */
export function switchedOffRefusal(assignee: string): string {
  return `${assignee} is switched off, so nothing would start this card. Send {assignment: "pool"} (no assignee) and a worker that can run it will claim it.`;
}

/** Statuses a card may leave the owner from: a blocked card is released as todo in the same patch (card camp-patch-unblock-to-pool-one-step). */
const RELEASABLE_FROM = new Set(['todo', 'blocked']);

/** Why a release is refused, naming the failed condition and the field to send instead (card 1864). */
function releaseRefusal(before: Raw, oldOwner: string, bossOwned: boolean, resulting: unknown, settled?: PoolOwnerCheck): string {
  const started = before.startedAt || before.doneAt || before.testsReady || before.testsCheckpoint || before.result ||
    before.claimStartedAt || before.heldAnswer || before.sendBacks ||
    (Array.isArray(before.stepsDone) && before.stepsDone.length) || (Array.isArray(before.results) && before.results.length);
  const code = before.kind === 'code';
  const returningPool = before.assignment === 'pool' && before.status === 'blocked';
  const why = before.assignment !== 'pool' && !bossOwned && !code ? `the card is ${String(before.assignment ?? 'manual')}, and only a pool card, a code card or the Boss's own card can be released to the pool`
    : !RELEASABLE_FROM.has(String(before.status)) ? `the card is ${String(before.status)} right now (a release is judged on the card's status before the patch) and its owner is not quota-blocked or switched off; only a todo or blocked card can be released`
    : resulting !== 'todo' ? `the edit leaves the card ${String(resulting)}; send status "todo" with the release`
    : !returningPool && (before.claimStartedAt || before.heldAnswer || (started && !code)) ? 'the card has been started (startedAt, a result, a claim start or steps done)'
    : !bossOwned ? (() => { const r = settled?.(oldOwner); return typeof r === 'string' ? r : 'the owner check is not wired (no settled check)'; })()
    : 'the edit is not an explicit pool edit';
  return `Releasing ownership of ${String(before.id ?? 'this card')} from ${oldOwner || 'its owner'} was refused: ${why}.`;
}

const POOL_GATE_FIELDS = ['assignment', 'assignee', 'status', 'reviewPassed', 'approveAction', 'netAllow', 'needs', 'supersededBy'];

/** Everything the pool check reads besides the card and the edit. */
export interface PoolEditSources {
  knownAgentIds?: ReadonlySet<string>;
  poolOwnerSettled?: PoolOwnerCheck;
  bossId?: string;
  ownerQuotaBlocked?: (id: string) => boolean;
  agentOff?: (id: string) => boolean;
  workerNeeds?: WorkerNeedsLookup;
}

/** The one way the plan and the write run the pool check, so they cannot be given different inputs
 *  (card task-20261222002632-628: the write passed fewer and refused what the plan had allowed). */
export function checkPoolEdit(before: Raw, edit: Raw, sources: PoolEditSources, bossSender: boolean): string | undefined {
  const owner = typeof before.assignee === 'string' ? before.assignee : '';
  // A switched-off owner runs nothing either, so it holds the card like a quota-blocked one and one patch releases a doing card (card camp-release-doing-card-from-off-agent).
  const ownerHeld = owner !== '' && (sources.ownerQuotaBlocked?.(owner) === true || sources.agentOff?.(owner) === true);
  return normalizePoolEdit(before, edit, sources.knownAgentIds, sources.poolOwnerSettled, sources.bossId, bossSender, ownerHeld, sources.workerNeeds);
}

export function normalizePoolEdit(before: Raw, edit: Raw, known?: ReadonlySet<string>, settled?: PoolOwnerCheck, bossId?: string, bossSender = false, ownerHeld = false, workerNeeds?: WorkerNeedsLookup): string | undefined {
  if (edit.assignment !== undefined && edit.assignment !== 'pool' && edit.assignment !== 'manual') return 'assignment must be pool or manual';
  if (edit.preferredAssignee !== undefined && edit.preferredAssignee !== null &&
      (typeof edit.preferredAssignee !== 'string' || !known?.has(edit.preferredAssignee))) {
    return 'preferredAssignee must name a known worker or be null';
  }
  const oldOwner = typeof before.assignee === 'string' ? before.assignee : '';
  if (before.assignment === 'pool' && edit.assignment === undefined && text(edit.assignee) && edit.assignee !== oldOwner) {
    edit.assignment = 'manual';
  }
  if (edit.assignment === 'manual') {
    if (!text(edit.assignee ?? before.assignee)) return 'Manual assignment needs an assignee.';
    if (edit.preferredAssignee != null) return 'preferredAssignee applies to pool cards.';
    Object.assign(edit, { claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, preferredAssignee: undefined });
    return;
  }
  const next = { ...before, ...edit };
  if (next.assignment !== 'pool') {
    if (edit.preferredAssignee != null) return 'preferredAssignee applies to pool cards.';
    return;
  }
  if (edit.assignment === 'pool' && text(edit.assignee)) return 'Choose either pool assignment or a manual assignee.';
  if (oldOwner && (edit.assignment === 'pool' || edit.assignee === '')) {
    // The release is judged on the status this patch sets, so a blocked card can be unblocked and pooled in one patch.
    const resulting = edit.status !== undefined ? edit.status : before.status;
    // A snip or other Boss-owned card carries no assignment field (manual by default), so only the
    // Boss's own cards may leave manual for the pool. Worker-owned cards must already be pool cards.
    const bossOwned = !!bossId && oldOwner === bossId;
    // A pool card returning from blocked (any kind) or a code card may go back to the pool after being started (cards 2113, 2177);
    // a todo card with claimStartedAt still blocks release so a recorded launch isn't yanked mid-start.
    // The Boss may release any started pool card that is todo or blocked: neither status means a worker is on it, and the refusal left no way out.
    const returningPool = (before.assignment === 'pool' && before.status === 'blocked') || (bossSender && before.assignment === 'pool');
    const code = before.kind === 'code';
    // A quota-blocked owner will not run any of its cards, so the Boss's explicit pool edit releases them from todo, doing or blocked (card 2259).
    const heldRelease = ownerHeld && bossSender && edit.assignment === 'pool' && (edit.status === undefined || edit.status === 'todo') &&
      (before.status === 'todo' || before.status === 'doing' || before.status === 'blocked');
    if (heldRelease) {
      edit.status = 'todo';
      next.status = 'todo';
    } else if (edit.assignment !== 'pool' || (before.assignment !== 'pool' && !bossOwned && !code) || !RELEASABLE_FROM.has(String(before.status)) || resulting !== 'todo' ||
        (!returningPool && (before.claimStartedAt || before.heldAnswer ||
        (!code && (before.startedAt || before.doneAt || before.testsReady || before.testsCheckpoint || before.result || before.sendBacks ||
        (Array.isArray(before.stepsDone) && before.stepsDone.length) ||
        (Array.isArray(before.results) && before.results.length))))) ||
        (!bossOwned && !bossSender && settled?.(oldOwner) !== true)) return releaseRefusal(before, oldOwner, bossOwned, resulting, settled);
    Object.assign(edit, { assignee: '', claimId: undefined, claimedAt: undefined, claimStartedAt: undefined, heldAnswer: undefined });
    next.assignee = '';
  }
  if (next.assignee === undefined || next.assignee === '') {
    // Card 3523: the Boss's doing patch on a released hand-off is a send-back: back to the pool, its author preferred.
    const author = cardOwner(before);
    if (next.status === 'doing' && bossSender && !oldOwner && author) {
      edit.status = 'todo';
      next.status = 'todo';
      if (!before.preferredAssignee && edit.preferredAssignee === undefined) edit.preferredAssignee = next.preferredAssignee = author;
    }
    if (next.status === 'doing') return 'An unclaimed pool card cannot be doing.';
    // A patch that closes or supersedes the card is not putting it into the pool's work (card 3064). Nor is one that
    // leaves the manual-assignment fields alone on a card already in the pool (notes, brief): it must not be refused
    // for a passed review it never touched (card 3990). The project and kind checks still run.
    const keepsGate = before.assignment === 'pool' && !POOL_GATE_FIELDS.some((k) => k in edit);
    // Card 3523: nor is a handed-off card waiting on the Boss (a review accept's reviewPassed, a merge ask): the pool
    // never claims it while it waits, and the hand-off released its assignee.
    const error = poolWorkError(next, keepsGate || edit.status === 'done' || edit.supersededBy !== undefined || handedOffWait(next));
    return error && needsChosenWorker(next as PoolCard) ? error + poolRefusalFix(next as PoolCard, [...(known ?? [])], bossId, workerNeeds) : error;
  }
  if (!text(next.assignee)) return 'A pool card needs an empty or valid assignee.';
}

/** Card 3390: a send-back ends the merge ask: clear the card's approveAction and dismiss its open question. */
export function endMergeAsk(card: Raw, patch: Raw, now: string): void {
  const action = isRaw(card.approveAction) ? card.approveAction : undefined;
  if (!action) return;
  const qa = Array.isArray(patch.humanQA) ? patch.humanQA : Array.isArray(card.humanQA) ? card.humanQA : null;
  if (qa) patch.humanQA = qa.map((e) => (isRaw(e) && e.q === action.q && !e.a && !e.dismissedAt ? { ...e, dismissedAt: now } : e));
  patch.approveAction = undefined;
}

const SENT_BACK_NOTE = 'Retired: the head this ask was about was sent back, so a Yes would act on code that no longer ships.';
const LEGACY_WAIT_TAG = 'review wait:';

/** Asks the harness wrote about a head (merge, review wait) carry a costKey marker; Lime's and the Boss's own asks never do. */
export function isHarnessHeadAsk(e: Raw, cardId: unknown): boolean {
  return typeof e.q === 'string' && (askCostKey(e.q) !== undefined || e.q.startsWith(`${String(cardId)} ${LEGACY_WAIT_TAG}`)
    || (e.askedBy === 'harness' && isMergeAskText(e.q)));
}

/** Card 642: a send-back retires every open harness ask about the old head, supersededBy the send-back, with a note.
 *  Card 596: `anyAuthor` (a rework, or the Boss's own send-back) also retires a merge ask the Boss wrote, but never one this patch adds. */
export function endHarnessHeadAsks(card: Raw, patch: Raw, now: string, anyAuthor = false): void {
  const before = new Set((Array.isArray(card.humanQA) ? card.humanQA : []).map((e) => (isRaw(e) ? e.q : undefined)));
  const ends = (e: unknown): e is Raw => isRaw(e) && !e.a && !e.dismissedAt && (isHarnessHeadAsk(e, card.id) || (anyAuthor && before.has(e.q) && isMergeAskText(e.q)));
  const qa = Array.isArray(patch.humanQA) ? patch.humanQA : Array.isArray(card.humanQA) ? card.humanQA : null;
  if (!qa || !qa.some(ends)) return;
  patch.humanQA = qa.map((e) => (ends(e) ? { ...e, dismissedAt: now, supersededBy: now, note: SENT_BACK_NOTE } : e));
}

/** A card's pending merge ask whose head already sits in its target is moot: the merge is
 *  done, so a Boss close clears the action and dismisses its question instead of holding. */
export function dismissMootMergeAsk(card: Raw, patch: Raw, m: TaskMessageInput): void {
  const action = isRaw(card.approveAction) ? card.approveAction : undefined;
  if (!action || typeof action.repo !== 'string' || typeof action.target !== 'string' || typeof action.head !== 'string') return;
  if (!(m.headOnBranch ?? headOnBranch)(action.repo, action.target, action.head)) return;
  const qa = Array.isArray(patch.humanQA) ? patch.humanQA : Array.isArray(card.humanQA) ? card.humanQA : [];
  patch.humanQA = qa.map((e) => (isRaw(e) && e.q === action.q && !e.a && !e.dismissedAt ? { ...e, dismissedAt: m.now } : e));
  patch.approveAction = undefined;
}

/** Executed-test count in a node --test run (tap "# pass N" or spec "ℹ pass N"); 0 when absent. */
export function passedTests(output: string): number {
  const m = /(?:^|\n)\s*(?:#|ℹ)\s+pass\s+(\d+)/.exec(output);
  return m ? Number(m[1]) : 0;
}

/** The pin lane's gate: tests of existing behaviour must PASS on the merge base, and must really have run. */
export interface RedOnBaseReopen { body: Raw; reason: string; subject: string; dropReason: string }

function pinReopen(card: { id: unknown }, run: RedOnBaseResult): RedOnBaseReopen | null {
  const why = run.red
    ? `these tests fail on the merge base (${run.files.join(', ')}), so they do not pin behaviour that already works. If the behaviour is broken on base, this is a bug card: ask the Boss to drop the pin lane.`
    : passedTests(run.output) === 0 ? `the base run of ${run.files.join(', ')} executed no passing test, so nothing is pinned. Make the files run at least one test.` : '';
  if (!why) return null;
  return {
    subject: run.red ? `testsReady refused on ${String(card.id)}: these pin tests fail on the merge base` : `testsReady refused on ${String(card.id)}: these pin tests ran no passing test on the merge base`,
    dropReason: `the pin-lane base check refused testsReady (${run.red ? 'the tests fail on the merge base' : 'no test passed on the merge base'}), and the harness could not clear it`,
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness (pin lane): ${why}` },
    reason: `testsReady refused (pin lane: tests of existing behaviour must be green on the merge base): ${why}\nRun output (tail):\n${run.output}`,
  };
}

/** Card 2033: the refusal for a worker's testsReady whose new or changed tests all pass on the merge base's src. */
export function notCatchingBugReason(run: RedOnBaseResult, engine: CampToolEngine): string {
  const reason = `testsReady refused: these tests do not catch the bug. Every new or changed test file (${run.files.join(', ')}) passes against the merge base's src, so none of them fails without your fix. Write a test that fails on the base, then send testsReady again. Run output (tail):\n${run.output}`;
  const landed = run.landed?.length ? `\nCommits on the base already name this card (${run.landed.join(', ')}): its fix may have landed while you worked. If so, do not rewrite the tests: send done saying "landed at ${run.landed[0]}" (the sha that landed it), and the harness routes it to the Boss as a close-as-landed, with no merge.` : '';
  if (!run.testsOnly) return `${reason}${landed}`;
  return `${reason}${landed}\nYour diff changes only test files, so a pasted run is accepted in its place: send testsReady again with its evidence set to the run of these tests against the old code (failing, or hung and killed), or with your fix reverted, as text: ${campToolCall('finish_card', engine)}'s evidence field, or testsReady.evidence in a task patch.\nIf the red was a broken test and the product code is correct, mail the Boss to turn the tests step off.`;
}

/** Card 912: testsReady declared at a head whose new tests already pass: name the red commit, or say to split the commit. */
function greenAtHeadReopen(card: { id: unknown }, redCommit: string | null): RedOnBaseReopen {
  const use = redCommit ? `Send testsReady again with head ${redCommit}, the nearest commit on your branch where these tests fail.` : 'No commit on your branch has them failing: split the tests and the fix into separate commits (tests first), then send testsReady at the tests-only commit.';
  return {
    subject: `testsReady refused on ${String(card.id)}: the new tests already pass at this head`,
    dropReason: 'the new tests already pass at the declared head, so testsReady was refused, and the harness could not clear it',
    body: { id: String(card.id), testsReady: null, notesAppend: 'testsReady cleared by the harness: the new tests already pass at the declared head (it holds the fix); the tests step is open again' },
    reason: `testsReady refused: the new tests already pass at this head, so it holds the fix, not the red tests. ${use}`,
  };
}

/** A coverage step's tests describe shipped behaviour, so one that fails on the merge base is wrong (or not coverage): the reopen refuses it. */
function coverageRedReopen(card: { id: unknown }, run: RedOnBaseResult): RedOnBaseReopen {
  return {
    subject: `testsReady refused on ${String(card.id)}: these coverage tests fail on the merge base`,
    dropReason: 'the coverage tests fail on the merge base, so testsReady was refused, and the harness could not clear it',
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness: coverage tests must pass on the merge base, but ${run.files.join(', ')} fail there; the tests step is open again` },
    reason: `testsReady refused: this is a coverage step (tests for behaviour already shipped), so every test must PASS against the merge base's src, and some of ${run.files.join(', ')} fail there. Fix the tests so they describe what the base does (or change the step kind to code if they test new behaviour), then send testsReady again. Run output (tail):\n${run.output}`,
  };
}

/** Card 2217: the refusal for a test-fix testsReady whose old tests pass on the base, so no broken test is shown. */
function testFixNotRedReason(run: RedOnBaseResult): string {
  const old = run.oldFiles?.length ? `the old test files (${run.oldFiles.join(', ')}) pass` : 'no old test file was changed or deleted';
  return `testsReady refused: a "${TEST_FIX_KIND}" testsReady says the old test was broken, but on the merge base ${old}, so there is no red old test to fix. Send an ordinary testsReady whose tests fail on the base, or change the stale test file the card is about.`;
}

/** Card task-20261228191334-819: the tests commit is the whole fix. A testsReady (still the card's, naming no uncovered step)
 *  on a tests-only diff whose base run showed the old test red and the branch's tests not red: nothing is left to implement.
 *  No kind is needed (the run derives it), except that a pin or coverage card's tests are never a fix. */
export function testFixConfirmed(card: { testsReady?: unknown; lane?: unknown; kind?: unknown; steps?: unknown }, head: string, run: RedOnBaseResult | null): boolean {
  const ready = card.testsReady;
  if (!run || !isRaw(ready) || ready.head !== head || ready.then !== 'implement') return false;
  if (ready.kind !== TEST_FIX_KIND && (isPinCard(card) || isCoverageCard(card as StepsCard))) return false;
  if (Array.isArray(ready.uncovered) && ready.uncovered.length) return false;
  return run.testsOnly && run.oldRed === true && !run.red;
}

/** Card 2033: the harness's reopen of a testsReady the base run refused: testsReady cleared (the tests step is open again) plus the reason for the worker. Null when the run is red or could not run, or the card moved on (done, or its testsReady is no longer `head`). Card 2060: a tests-only card's green run is accepted when its testsReady carries the worker's pasted evidence. */
export function redOnBaseReopen(card: { id: unknown; status?: unknown; testsReady?: unknown; lane?: unknown; kind?: unknown; steps?: unknown }, head: string, run: RedOnBaseResult | null, engine: CampToolEngine): RedOnBaseReopen | null {
  if (!run || card.status === 'done') return null;
  const ready = card.testsReady;
  if (!isRaw(ready) || ready.head !== head) return null;
  if (isPinCard(card)) return pinReopen(card, run);
  if (isCoverageCard(card as StepsCard)) return run.red ? coverageRedReopen(card, run) : null;
  if (run.red) return run.greenAtHead && ready.nothingToImplement !== true ? greenAtHeadReopen(card, run.greenAtHead.redCommit) : null;
  // oldRed is set only by a test-fix run, asked for or derived.
  if (run.testsOnly && run.oldRed === true) return null;
  if (ready.kind === TEST_FIX_KIND && run.testsOnly) {
    return {
      subject: `testsReady refused on ${String(card.id)}: the old test does not fail on the merge base`,
      dropReason: 'the old test passes on the merge base, so the test-fix testsReady was refused, and the harness could not clear it',
      body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness: a ${TEST_FIX_KIND} testsReady whose old test does not fail on the merge base; the tests step is open again` },
      reason: testFixNotRedReason(run),
    };
  }
  if (ready.kind !== TEST_FIX_KIND && run.testsOnly && typeof ready.evidence === 'string' && ready.evidence.trim()) return null;
  return {
    subject: `testsReady refused on ${String(card.id)}: these tests do not catch the bug`,
    dropReason: 'the tests pass on the merge base, so testsReady was refused, and the harness could not clear it',
    body: { id: String(card.id), testsReady: null, notesAppend: `testsReady cleared by the harness: these tests do not catch the bug (${run.files.join(', ')} pass on the merge base); the tests step is open again` },
    reason: notCatchingBugReason(run, engine),
  };
}

/** What a waitingOn park or unpark (card 2400) adds to the patch, or why it is refused. A worker parks its own open
 *  card, the Boss any open card (a doing card goes back to todo, so it holds no restart); waitingOn null lifts a park,
 *  from the worker or the Boss, only with a notesAppend saying what changed. A worker cannot start a card its park still holds. */
export function planPark(card: Raw, b: Raw, m: TaskMessageInput, id: string, patch: Raw): Raw | string {
  const held = workerWaitOf(card);
  const passed = held?.kind === 'date' && Date.parse(m.now) >= Date.parse(held.until);
  const holds = held !== null && !passed && computeWaitingOn(card, m.tasks).some((w) => w.kind === held.kind && (held.kind !== 'card' || (w.kind === 'card' && w.id === held.id)));
  if (b.waitingOn === null) {
    if (!held) return `waitingOn null lifts a park, and ${id} is not parked`;
    if (!text(b.notesAppend)) return 'waitingOn null lifts a park only with a notesAppend saying what changed';
    return { workerWait: undefined };
  }
  if (isRaw(b.waitingOn)) {
    if (card.status === 'done') return `waitingOn cannot park ${id}: it is done`;
    // Card 2286: nor a card this same patch closes (status done, or supersededBy, which closes it).
    if (b.status === 'done' || patch.status === 'done') return `a park cannot be set on ${id} in the patch that closes it: a done card waits on nothing`;
    const wait = planWorkerWait(b.waitingOn, id, m.tasks, m.now);
    if (typeof wait === 'string') return wait;
    return { workerWait: wait, ...(b.status === 'doing' || (b.status === undefined && card.status === 'doing') ? { status: 'todo' } : {}) };
  }
  if (!m.isBoss && b.status === 'doing' && passed) {
    // The date it waited on is behind us: the patch lifts the park itself, no need to wait for the next worker-wake beat.
    const prior = patch.notes !== undefined ? patch.notes : card.notes;
    const note = `park released: the date it waited on (${held.until}) has passed.`;
    const joined = joinNote(prior, note);
    return joined === undefined ? { workerWait: undefined } : { workerWait: undefined, notes: joined as typeof patch.notes };
  }
  // A Boss assignment onto a wait the release beat already counts as over lifts it here; an open wait is left to the refusal below.
  const over = m.isBoss && text(b.assignee) && b.waitingOn === undefined ? releaseWorkerWaitsPlan(m.tasks, { now: m.now }).find((r) => r.id === id) : undefined;
  if (over) {
    const joined = joinNote(patch.notes !== undefined ? patch.notes : card.notes, over.note);
    return joined === undefined ? { workerWait: undefined } : { workerWait: undefined, notes: joined as typeof patch.notes };
  }
  if (!m.isBoss && b.status === 'doing' && holds) {
    return `${id} is parked (waitingOn ${held.kind}); lift the park with waitingOn null and a notesAppend saying what changed, then start it`;
  }
  return {};
}

/** Card 2286: a card that waits (a park, or a done with the Boss) gives up its assignee in the same write (settleHandoff
 *  rule e, card 3523), so a Boss patch naming an assignee for it would report the field applied and store ''. The patch
 *  is settled here the way the write settles it, and refused when the assignee it sent would not be the one stored. */
export function assigneeDropRefusal(card: Raw | undefined, patch: Raw, b: Raw, m: TaskMessageInput, id: string): string | null {
  const sent = typeof b.assignee === 'string' ? b.assignee : '';
  if (!sent) return null;
  const planned = Object.fromEntries(Object.entries({ ...card, ...patch }).filter(([, v]) => v !== undefined));
  const claim = planned.claimId;
  const others = m.tasks.filter((t) => !(isRaw(t) && t.id === id));
  const sharedClaim = typeof claim === 'string' && sharedClaimIds([...others, planned]).has(claim);
  const settled = settleHandoff(card, planned, m.now, { sharedClaim }).card;
  if (settled.assignee === sent) return null;
  const wait = workerWaitOf(planned);
  const why = wait ? `it is parked (waitingOn ${wait.kind}${wait.kind === 'date' ? ' until ' + wait.until : ''})` : 'its done waits on the Boss';
  const fix = !card ? 'create it without the assignee (preferredAssignee names a worker as a hint), or without waitUntil'
    : wait ? 'lift the park in the same patch (waitingOn null and a notesAppend saying what changed), or move its date with waitUntil and leave the assignee out' : 'close it or send it back first';
  return `assignee "${sent}" would not be kept on ${id}: ${why}, and a waiting card is released to the pool in the same write; ${fix}`;
}

export function filesBetweenCommits(worktree: string, from: string, to: string): string[] {
  const r = approvedGit(worktree, ['diff', '--name-only', from, to]);
  if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr.trim() || `exit ${r.status}`}`);
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}
