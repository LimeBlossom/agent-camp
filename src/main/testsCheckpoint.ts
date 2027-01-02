/**
 * Tests-to-implementation checkpoint. A senior that wrote the failing tests and will
 * implement the same card declares `testsReady` with then:"implement" (taskPatch.ts).
 * The harness writes the agent's handoff and restarts it fresh on the card, on its
 * current model, unless the step after the tests is of another kind (shared/cardSteps.ts):
 * then the fresh start re-picks, so an art step reaches the engine reserved for art.
 * Nothing asks Lime. Pure over `CheckpointDeps`.
 */
import type { AgentModelEntry } from '../shared/modelBalance';
import { cardSteps, currentStep, isCoverageCard, isTestsStep, stepLabel, type StepsCard } from '../shared/cardSteps';
import type { SwitchResult } from './modelSwitch';
import { isTestsOnlyRole } from '../shared/agentRole';
import { provesFixAtHead } from './symptomCheck';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';

/** 'test-fix' is a no-restart settle the base run proved (card task-20261228191334-819): a result quoting the old failure does not undo it. */
export type CheckpointOutcome = 'restart' | 'no-restart' | 'test-fix';

/** What the harness saw at the branch head: its changed tests pass or fail there, or could not be run. 'tests-pass' and 'tests-only' are the same two
 *  for a head that changes only test files: passing there means they pass on the base, so the tests are the whole work. */
export type HeadRun = 'green' | 'red' | 'unrun' | 'tests-pass' | 'tests-only';

/** Recorded on a settled checkpoint: the head holds the fix, or the harness did not see its tests fail there and cannot tell. */
export type FixInHead = 'yes' | 'unknown';

export interface TestsReady { branch: string; worktree: string; head: string; then: string; uncovered?: unknown; nothingToImplement?: unknown }

/** Whether the declaration names every non-tests step of the card uncovered, so no failing test exists to implement against. */
export function coversNoStep(card: StepsCard, ready: TestsReady): boolean {
  if (!Array.isArray(ready.uncovered) || !ready.uncovered.length) return false;
  const named = new Set(ready.uncovered.map((e) => (e as { step?: unknown } | null)?.step));
  const work = cardSteps(card).filter((s) => !isTestsStep(s)).length;
  return work > 0 && Array.from({ length: work }, (_, i) => i + 1).every((n) => named.has(n));
}

export interface CheckpointAgentView {
  id: string;
  name: string;
  isGod: boolean;
  role?: string;
  current: AgentModelEntry;
  walk: AgentModelEntry[];
  live: boolean;
}

/** Process claim (test/process-claims.test.cjs): what a testsReady handoff starts. Prompts and docs interpolate it. */
export const TESTS_READY_CLAIM = 'handoff written, fresh session on the implementer\'s current model; nothing asks Lime; no restart when nothing is left to implement';

export interface CheckpointDeps {
  agent(id: string): CheckpointAgentView | null;
  /** `result` is the worker's finish_card summary, written in the same patch as testsReady: its declared run. */
  card(id: string): ({ id: string; assignee?: string; testsCheckpoint?: unknown; result?: unknown; symptomCheck?: unknown } & StepsCard) | null;
  /** Write agents/<id>/handoff.md from the session that is ending. */
  writeHandoff(agentId: string, ready: TestsReady): Promise<void>;
  /** Mark the card's checkpoint done and record `note` on it. Sends nothing. */
  /** outcome: 'restart' when the worker restarts for the implement step, else 'no-restart' (the done gate reads it). head: the testsReady head it settled for. */
  settle(cardId: string, note: string, outcome: CheckpointOutcome, head: string, fixInHead?: FixInHead): void;
  /** Clear the checkpoint this signal settled, after its fresh restart failed, so the next signal retries. Only called while the guard in run() holds. */
  unsettle(cardId: string, agentId: string): void;
  /** Keep the "implement now" mail back until `agentId`'s restart is carried out. */
  holdMail(agentId: string, cardId: string): void;
  /** Send the "implement now" mail held for `agentId` (no restart is coming, or it already happened). */
  releaseMail(agentId: string): void;
  /** Mail the worker: it declared testsReady expecting a fresh session, so without word it ends its turn and waits. */
  tell(agentId: string, cardId: string, body: string): void;
  /** What the testsReady head shows (judgeHead); true means source changed and the tests were not judged. Weighed by fixIsIn. Optional; a throw shows nothing. */
  holdsFix?(ready: TestsReady): Promise<boolean | HeadRun>;
  switcher: {
    freshRestart(agentId: string, reason: string, opts?: { repick?: boolean }): Promise<SwitchResult>;
  };
  /** True while the card's project is switched off: the checkpoint waits as under turnsHeld. */
  heldOff?: (cardId: string) => boolean;
  /** The saved copy of the waits a switch holds (projectSwitches.ts checkpointWaits). */
  waits?: { load(): [string, { cardId: string; ready: TestsReady }][]; save(rows: [string, { cardId: string; ready: TestsReady }][]): void };
  /** Whether a restart or shutdown is pending (restartPending.ts newTurnHeld): the checkpoint waits, then resumeHeld replays it. */
  turnsHeld(): boolean;
  ledger(event: Record<string, unknown>): void;
}

const TEST_PATH = /(^|\/)([\w.-]*\.)?([Tt]ests?|test-support|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(Tests?|Spec)\.cs$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$|_tests?\.rs$|(^|\/)test[-_][^/]*\.(sh|bash)$|[-_.]test\.(sh|bash)$/;

/** True when every changed file is a test file (also true for no files: nothing changed holds no fix). */
export function onlyTestFiles(files: readonly string[]): boolean {
  return files.every((f) => TEST_PATH.test(f));
}

/**
 * Card loojw1: the head holds the fix only when its changed tests pass at the head. A src diff alone is not enough
 * (a carried commit from another card touches src while the tests stay red). A run that cannot run (null) or throws is
 * never the fix on its own.
 */
export async function judgeHead(ready: TestsReady, deps: HeadDeps): Promise<HeadRun> {
  let testsOnly = true; // a git read that fails names no source change
  try {
    testsOnly = onlyTestFiles(deps.changedFiles(ready));
    const run = await deps.redAtHead(ready);
    if (run) return run.red ? 'red' : testsOnly ? 'tests-pass' : 'green';
  } catch { /* not judged */ }
  return testsOnly ? 'tests-only' : 'unrun';
}

export interface HeadDeps { changedFiles(ready: TestsReady): string[]; redAtHead(ready: TestsReady): Promise<{ red: boolean } | null> }

/** What is known about a testsReady head: the head run, nothingToImplement, the run declared in the card result, and a symptomCheck at that head. */
export interface HeadEvidence { seen: boolean | HeadRun; claimed: boolean; declared: 'red' | 'green' | null; proven: boolean }

/** The one rule for settling with no restart: nothing red is known, and something positive says the fix is in. */
export function fixIsIn({ seen, claimed, declared, proven }: HeadEvidence): boolean {
  if (seen === 'red' || declared === 'red') return false;
  if (claimed || proven || seen === 'green') return true;
  return (seen === 'unrun' || seen === true) && declared === 'green';
}

/** Settled for this agent: a checkpoint settled for an earlier assignee does not settle a card reassigned since (card 1183). */
export function checkpointSettledFor(card: { testsReady?: { head?: string } | undefined; testsCheckpoint?: { state?: string; assignee?: string; head?: string } | undefined }, agentId: string): boolean {
  const cp = card.testsCheckpoint;
  return cp !== undefined && cp.state === 'done' && cp.assignee === agentId && cp.head !== undefined && cp.head === card.testsReady?.head;
}

/** "Failed 7", "# pass 12": the label before its count. */
const LABEL_FIRST = /\b(pass|fail)(?:ed|ing|ures?|es|s)?\s*[:=]?\s*(\d+)/gi;
/** "7 failed", "2 fail/3 pass": the count before its label. */
const COUNT_FIRST = /(\d+)\s*(?:tests?\s+)?(pass|fail)(?:ed|ing|ures?|es|s)?\b/gi;

/** "18 of 18 ok": every one passed. "3 of 18 ok": the other 15 failed. */
const ALL_OF = /\b(\d+)\s*(?:of|\/)\s*(\d+)\s*(?:tests?\s+)?ok\b/gi;

/** Pass and fail counts; a number a label already claimed ("pass 4 fail 0") is not read again as "4 fail". */
function runCounts(text: string): { pass: number[]; fail: number[] } {
  const out = { pass: [] as number[], fail: [] as number[] };
  const labelFirst = [...text.matchAll(LABEL_FIRST)];
  const countFirst = [...text.matchAll(COUNT_FIRST)];
  const labelStarts = new Set(labelFirst.map((m) => m.index ?? 0));
  // "3 passed 2 failed": the 2 is "failed"'s own count when that label carries no number after it.
  const ownedByNextLabel = new Set<number>();
  for (const m of countFirst) {
    const labelAt = (m.index ?? 0) + m[0].search(/[a-z]/i);
    if (!labelStarts.has(labelAt)) ownedByNextLabel.add(m.index ?? 0);
  }
  const claimed = new Set<number>();
  for (const m of labelFirst) {
    const numAt = (m.index ?? 0) + m[0].length - m[2].length;
    if (ownedByNextLabel.has(numAt)) continue;
    claimed.add(numAt);
    out[m[1].toLowerCase() as 'pass' | 'fail'].push(Number(m[2]));
  }
  for (const m of countFirst) {
    if (!claimed.has(m.index ?? 0)) out[m[2].toLowerCase() as 'pass' | 'fail'].push(Number(m[1]));
  }
  for (const m of text.matchAll(ALL_OF)) {
    const short = Number(m[2]) - Number(m[1]);
    if (short > 0) out.fail.push(short);
    else if (short === 0) out.pass.push(Number(m[1]));
  }
  return out;
}

/** What a worker's pasted run says, from its verbatim counts: red (a fail count above 0), green (no failures and some passes) or null (no counts). */
export function declaredRun(text: unknown): 'red' | 'green' | null {
  if (typeof text !== 'string' || !text) return null;
  const { pass, fail } = runCounts(text);
  if (fail.some((n) => n > 0)) return 'red';
  return pass.some((n) => n > 0) ? 'green' : null;
}

interface SettledCard { result?: unknown; symptomCheck?: unknown; testsReady?: { head?: string; nothingToImplement?: unknown } | undefined; testsCheckpoint?: { outcome?: string; fixInHead?: FixInHead } | undefined }

/** Whether the settled checkpoint found the fix in the head, or could not tell and the card now shows it at `head`: a symptomCheck there,
 *  or the worker's nothingToImplement for that head with no red declared run. Read from the card, so a claim sent after the restart counts. */
export function fixShownAt(card: SettledCard, head: string | undefined): boolean {
  const found = card.testsCheckpoint?.fixInHead;
  if (found !== 'unknown') return found === 'yes';
  const claimed = card.testsReady?.nothingToImplement === true && head !== undefined && card.testsReady.head === head;
  return provesFixAtHead(card.symptomCheck, head) || (claimed && declaredRun(card.result) !== 'red');
}

/** A no-restart checkpoint on a card whose own declared run is red: the tests head holds no fix, so the card is still on its tests step.
 *  A red run quoted from before the fix (or with it reverted) does not count once the fix is shown in the head. */
export function settledOnRedDeclaredRun(card: SettledCard): boolean {
  return card.testsCheckpoint?.outcome === 'no-restart' && declaredRun(card.result) === 'red' && !fixShownAt(card, card.testsReady?.head);
}

/** What a worker is told when the harness did not see the tests fail at `head`: both ways on, with no filler commit. */
export function noRedSeenHelp(head: string, engine: CampToolEngine): string {
  return `Camp saw no test fail at ${head.slice(0, 8)}. If nothing is left to implement, add no commit: call ${campToolCall('finish_card', engine)} again with uncovered and nothingToImplement:true, quoting no failing run. Else implement.`;
}

/** A done written after the checkpoint resolved for its sender is finished work, even at the testsReady head (the fix sat
 *  in the tests commit): the reviewer judges whether the tests cover it. A done from before an implement restart is not,
 *  and neither is one on a no-restart settle whose declared run is red. The caller checks which head the done names. */
export function finishedAfterCheckpoint(card: { result?: unknown; testsReady?: { then?: unknown; head?: string }; testsCheckpoint?: { state?: string; outcome?: string; assignee?: string; head?: string; resolvedAt?: string } }, sender: string, writtenAtMs: number): boolean {
  const cp = card.testsCheckpoint;
  if (card.testsReady?.then !== 'implement' || !cp || !checkpointSettledFor(card, sender)) return false;
  if (cp.outcome === 'restart' && !(writtenAtMs > Date.parse(cp.resolvedAt ?? ''))) return false;
  return !settledOnRedDeclaredRun(card);
}

export const TEST_FIX_CONTINUE = 'No restart is coming: the base run confirmed your test-fix (the old test fails on the merge base), so your testsReady head is the whole fix and there is no implement session. Send your done now.';

export const ALL_UNCOVERED_CONTINUE = 'No restart is coming: your testsReady names every step uncovered, so there is no implement session. Continue the card in this session now, through to your done message.';

export const COVERAGE_CONTINUE = 'No restart is coming: this is a coverage step, its tests already pass on the base and there is no code to implement. Continue the card in this session now, through to your done message.';

export const FIX_IN_HEAD_CONTINUE = 'No restart is coming: your testsReady head already holds the fix, so there is no implement session. Continue the card in this session now, through to your done message.';

export const RESTART_FAILED_CONTINUE = 'No restart is coming: the queued restart timed out, so there is no implement session. Continue the card in this session now, through to your done message.';
export const NOT_LIVE_CONTINUE = 'No restart is coming: your testsReady landed while your session was not live, so there is no implement session. Continue the card in this session now, through to your done message.';

export function createTestsCheckpoint(deps: CheckpointDeps) {
  /** Checkpoints that arrived under a pending restart or shutdown, latest per agent. A restart that fires drops them:
   *  the next session starts on the card with testsReady set, on its implement step. */
  const held = new Map<string, { cardId: string; ready: TestsReady }>();
  /** The card and head of each wait a switch has held. */
  const switchHeld = new Set<string>();

  /** Whether a testsReady declaration from `agentId` on `cardId` starts the checkpoint. */
  function eligible(agentId: string, cardId: string, ready: TestsReady) {
    if (ready.then !== 'implement') return null;
    const a = deps.agent(agentId);
    if (!a || a.isGod || isTestsOnlyRole(a.role)) return null;
    const card = deps.card(cardId);
    if (!card || card.assignee !== agentId || checkpointSettledFor(card as Parameters<typeof checkpointSettledFor>[0], agentId)) return null;
    return { a, card };
  }

  /** Whether the card is still the one this signal started on: open, same assignee, same testsReady head, checkpoint unsettled. Rechecked after every await. */
  function stillCurrent(agentId: string, cardId: string, ready: TestsReady): boolean {
    const card = deps.card(cardId) as ({ status?: string; testsReady?: { head?: string } } & ReturnType<CheckpointDeps['card']>) | null;
    if (!card || card.assignee !== agentId || checkpointSettledFor(card as Parameters<typeof checkpointSettledFor>[0], agentId)) return false;
    if (card.status !== undefined && card.status !== 'todo' && card.status !== 'doing' && card.status !== 'blocked') return false;
    if (card.testsReady?.head !== undefined && card.testsReady.head !== ready.head) return false;
    return true;
  }

  /** card+head signals still running: a repeat testsReady for the same head, including re-armed signals (card 1183), must not run the checkpoint twice. Removed when the signal ends, however it ends. */
  const inFlight = new Set<string>();
  /** Which card+head signal currently holds each agent's implement mail. */
  const holder = new Map<string, string>();
  /** Queued restarts a timeout may still recover: cleared when the restart applies or any hold on the agent ends other than by timeout, so a later step restart's timeout never reaches an old card. */
  const recoverable = new Map<string, string>();

  async function onSignal(agentId: string, cardId: string, ready: TestsReady): Promise<{ fired: boolean }> {
    const key = `${cardId}\u0000${ready.head}\u0000${agentId}`;
    if (inFlight.has(key)) return { fired: false };
    inFlight.add(key);
    try { return await run(agentId, cardId, ready); } finally { inFlight.delete(key); }
  }

  async function run(agentId: string, cardId: string, ready: TestsReady): Promise<{ fired: boolean }> {
    const hit = eligible(agentId, cardId, ready);
    if (!hit) return { fired: false };
    const { a, card } = hit;
    // Ahead of the not-live settle below, which would mail the worker about a held card.
    if (deps.heldOff?.(cardId)) return wait(agentId, cardId, ready);
    if (!a.live) {
      // Mid-restart (stall restart): no session to end, and a silent skip left the checkpoint pending forever (card 863). Settle with no restart and tell the worker.
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} arrived while ${a.name} was not live; no implement session. The worker continues on the card.`, 'no-restart', ready.head);
      deps.ledger({ kind: 'tests-checkpoint', phase: 'not-live', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, NOT_LIVE_CONTINUE);
      return { fired: false };
    }
    if (isCoverageCard(card)) {
      // Coverage tests describe shipped behaviour and pass on the base: there is nothing to implement, so no restart.
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} is a coverage step (tests for shipped behaviour); no implement session. The worker continues on the card.`, 'no-restart', ready.head);
      deps.ledger({ kind: 'tests-checkpoint', phase: 'coverage', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, COVERAGE_CONTINUE);
      return { fired: false };
    }
    if (coversNoStep(card, ready)) {
      if (deps.turnsHeld() || deps.heldOff?.(cardId)) return wait(agentId, cardId, ready);
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} declares every step uncovered; no implement session. The worker continues on the card.`, 'no-restart', ready.head);
      deps.ledger({ kind: 'tests-checkpoint', phase: 'all-uncovered', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, ALL_UNCOVERED_CONTINUE);
      return { fired: false };
    }
    // The fix is in (fixIsIn): the work is finished. Settle so it never repeats; no restart or handoff, but tell
    // the worker to carry on, since it ended its turn expecting one.
    let seen: boolean | HeadRun = false;
    try { seen = (await deps.holdsFix?.(ready)) ?? false; } catch { /* the head shows nothing */ }
    const claimed = ready.nothingToImplement === true;
    const fixed = fixIsIn({ seen, claimed, declared: declaredRun(card.result), proven: provesFixAtHead(card.symptomCheck, ready.head) });
    const headRun = { ...(typeof seen === 'string' ? { headRun: seen } : {}), ...(claimed ? { claimed } : {}) };
    if (!stillCurrent(agentId, cardId, ready)) return { fired: false };
    if (fixed) {
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} already holds the fix; no implement session. The card goes to review on the worker's done.`, 'no-restart', ready.head, 'yes');
      deps.ledger({ kind: 'tests-checkpoint', phase: 'fix-in-head', agentId, cardId, branch: ready.branch, head: ready.head, ...headRun });
      deps.tell(agentId, cardId, FIX_IN_HEAD_CONTINUE);
      return { fired: false };
    }
    if (deps.turnsHeld() || deps.heldOff?.(cardId)) return wait(agentId, cardId, ready);
    const before = currentStep({ ...card, testsReady: undefined });
    const after = currentStep({ ...card, testsReady: ready });
    const repick = after.kind !== undefined && after.kind !== before.kind;
    try { await deps.writeHandoff(agentId, ready); } catch { /* a missing note must not stop the checkpoint */ }
    if (!stillCurrent(agentId, cardId, ready)) return { fired: false };
    const note = repick
      ? `Checkpoint: failing tests committed; ${stepLabel(after)} starts in a fresh session on the engine its kind picks.`
      : `Checkpoint: failing tests committed; implementing on ${a.name}'s current model in a fresh session.`;
    // Only a run Camp saw fail holds the head for good: after any other restart the worker can still show nothing is left (fixShownAt).
    deps.settle(cardId, note, 'restart', ready.head, seen === 'red' ? undefined : 'unknown');
    // The mail goes to the fresh session only: held until the restart runs, never read by this one.
    try { deps.holdMail(agentId, cardId); } catch (e) {
      // holdMail may have applied part of the hold before throwing; no signal holds the mail here, so free it unless another signal's hold is live.
      if (!holder.has(agentId)) { try { deps.releaseMail(agentId); } catch { /* best effort */ } }
      throw e;
    }
    const key = `${cardId}\u0000${ready.head}\u0000${agentId}`;
    holder.set(agentId, key);
    recoverable.set(agentId, key);
    // Only the signal that holds the mail may lift it: a stale old-head signal ending late must not free the new head's hold.
    /** After a failed restart: clear our settle only while the card is still the one we settled (open, same assignee and head, settled for us). */
    const rollback = () => {
      try {
        const c = deps.card(cardId) as ({ status?: string; testsReady?: { head?: string } } & NonNullable<ReturnType<CheckpointDeps['card']>>) | null;
        if (!c || c.assignee !== agentId || !checkpointSettledFor(c as { testsCheckpoint?: { assignee?: string } }, agentId)) return;
        if (c.status !== undefined && c.status !== 'todo' && c.status !== 'doing' && c.status !== 'blocked') return;
        if (c.testsReady?.head !== undefined && c.testsReady.head !== ready.head) return;
        deps.unsettle(cardId, agentId);
      } catch { /* rollback failed: the original restart error stays the one reported */ }
    };
    const release = () => { if (holder.get(agentId) === key) { holder.delete(agentId); recoverable.delete(agentId); deps.releaseMail(agentId); } };
    let r: Awaited<ReturnType<typeof deps.switcher.freshRestart>>;
    try { r = await deps.switcher.freshRestart(agentId, 'checkpoint', repick ? { repick: true } : undefined); } catch (e) { rollback(); try { release(); } catch { /* mail release failed */ } throw e; }
    if (!r.ok) rollback();
    if (!r.ok || r.state === 'applied') release();
    // Card 2476: a restart that did not happen is not fired, so callers keep the worker's held done instead of dropping it for a session that never starts.
    if (!r.ok) {
      deps.ledger({ kind: 'tests-checkpoint', phase: 'restart-failed', agentId, cardId, branch: ready.branch, head: ready.head });
      return { fired: false };
    }
    deps.ledger({ kind: 'tests-checkpoint', phase: 'restarted', agentId, cardId, branch: ready.branch, head: ready.head, ...headRun });
    return { fired: true };
  }

  /** A queued restart timed out (expireSwitchHold): no implement session is coming, so re-settle the checkpoint as no-restart and tell the worker to continue; the settle re-routes any held done. */
  function restartFailed(agentId: string): boolean {
    const key = recoverable.get(agentId);
    if (!key) return false;
    recoverable.delete(agentId);
    if (holder.get(agentId) === key) holder.delete(agentId);
    const [cardId, head = ''] = key.split('\u0000');
    // holder is not cleared when a queued restart applies, so only a checkpoint still settled as 'restart' is ours to recover.
    const settled = (deps.card(cardId) as { testsCheckpoint?: { outcome?: string; fixInHead?: FixInHead } } | null)?.testsCheckpoint;
    if (settled?.outcome !== 'restart') return false;
    deps.settle(cardId, `Checkpoint: the queued restart for testsReady head ${head.slice(0, 8)} timed out; no implement session. The worker continues on the card.`, 'no-restart', head, settled.fixInHead);
    deps.ledger({ kind: 'tests-checkpoint', phase: 'restart-failed', agentId, cardId, head });
    deps.tell(agentId, cardId, RESTART_FAILED_CONTINUE);
    return true;
  }

  /** The agent's restart applied or its hold ended without timing out: no later timeout may recover this checkpoint. */
  function restartSettled(agentId: string): void { recoverable.delete(agentId); }

  /** Fire-and-forget entry for the testsReady observer: a restart that throws is logged, never an unhandled rejection (card 1183). */
  async function observe(agentId: string, cardId: string, ready: TestsReady): Promise<{ fired: boolean }> {
    try { return await onSignal(agentId, cardId, ready); } catch (e) {
      try { deps.ledger({ kind: 'tests-checkpoint', phase: 'signal-failed', agentId, cardId, branch: ready.branch, head: ready.head, error: String((e as Error)?.message ?? e) }); } catch { /* log unavailable */ }
      return { fired: false };
    }
  }

  /** Under a pending restart or shutdown the branches that start a turn (the continue mail, the fresh session) wait
   *  whole: nothing is settled, written or sent. The fix-in-head settle starts no turn, so it still runs. */
  function wait(agentId: string, cardId: string, ready: TestsReady): { fired: boolean } {
    held.set(agentId, { cardId, ready });
    if (deps.heldOff?.(cardId)) switchHeld.add(`${cardId} ${ready.head}`);
    saveWaits();
    deps.ledger({ kind: 'tests-checkpoint', phase: 'held', agentId, cardId, branch: ready.branch, head: ready.head });
    return { fired: false };
  }

  /** Replays each held checkpoint once through onSignal (the hold was lifted without a restart). */
  async function resumeHeld(): Promise<void> {
    for (const [agentId, w] of deps.waits?.load() ?? []) {
      switchHeld.add(`${w.cardId} ${w.ready.head}`);
      if (!held.has(agentId)) held.set(agentId, w);
    }
    const waiting = [...held.entries()];
    held.clear();
    for (const [agentId, { cardId, ready }] of waiting) {
      try { await onSignal(agentId, cardId, ready); } catch (e) {
        deps.ledger({ kind: 'tests-checkpoint', phase: 'resume-failed', agentId, cardId, error: String(e) });
      }
    }
    saveWaits();
  }

  function saveWaits(): void {
    deps.waits?.save([...held].filter(([, w]) => switchHeld.has(`${w.cardId} ${w.ready.head}`)));
  }

  return { onSignal, observe, restartFailed, restartSettled, resumeHeld };
}

export type TestsCheckpoint = ReturnType<typeof createTestsCheckpoint>;
