// A done whose typecheck was killed or never started is held (piece typecheckRun, in held-dones.json) and the harness runs
// the check again on the same head until it says pass or fail. The worker is not mailed: it has nothing to fix. A pass and
// a fail both replay the done, and the done gate then lets it through or refuses it with the compiler errors.
import type { HiveManager } from './hive';
import type { HeldDone, PieceHeldDone, TypecheckRunNote } from './hiveTypes';
import { noVerdict, type NoVerdictCause, type TypecheckNoVerdict } from './typecheckOutcome';
import { liveTimings } from './timings';

const seconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** Notes one no-verdict run on the hold and sets the wait before the next. The configured number of them on one head
 *  mails the Boss (once per head, kept on the card); the re-runs go on after it. */
function noteNoVerdict(hive: HiveManager, cardId: string, held: PieceHeldDone, head: string | undefined, run: TypecheckNoVerdict): void {
  const timings = liveTimings();
  const tries = Math.ceil(timings.typecheckNoVerdictTries);
  const prior = held.piece === 'typecheckRun' && held.head === head ? held.typecheckRuns ?? [] : [];
  const note: TypecheckRunNote = { cause: run.cause, durationMs: run.durationMs, load1: run.load1, endedAt: run.endedAt };
  const runs = [...prior, note].slice(-tries);
  held.piece = 'typecheckRun';
  held.head = head;
  held.typecheckRuns = runs;
  held.nextAt = new Date(Date.now() + timings.typecheckRetryWaitMs).toISOString();
  hive.savePieceHeldDones();
  hive.appendLog({ kind: 'done-held-typecheck-no-verdict', from: held.from, id: cardId, head, ...note, nextAt: held.nextAt });
  if (runs.length < tries) return;
  const at = head ? head.slice(0, 9) : 'an unreadable head';
  const list = runs.map((r) => `- ${r.cause} after ${seconds(r.durationMs)}, load average ${r.load1.toFixed(1)}`).join('\n');
  const slow = `If the load stays high, lower it, or raise timings.typecheckTimeoutMs (now ${seconds(timings.typecheckTimeoutMs)}) in config.json.`;
  const broken = 'Fix what the last run names; waiting or a longer timeout will not clear it.';
  const remedies: Record<NoVerdictCause, string> = { timeout: slow, signal: slow, 'not-started': broken, cleanup: broken };
  const remedy = head ? remedies[run.cause] : 'Repair or recreate the worktree; the check runs as soon as its head can be read.';
  hive.bossException(cardId,'camp-failure', `typecheck-no-verdict:${head ?? ''}`, `${cardId}: ${runs.length} typecheck runs in a row gave no verdict`,
    `The done from ${held.from} on ${cardId} is held at ${at}: its typecheck gave no verdict ${runs.length} time(s) in a row, so nothing is known about its types and nothing merged.\n${list}\nLast run: ${run.detail}\nThe harness keeps re-running it every ${seconds(timings.typecheckRetryWaitMs)}, so the done needs no action from the worker. ${remedy}`);
}

/** Holds a done whose typecheck gave no verdict. A done resent at the same head keeps the runs and the wait of the hold it
 *  replaces. No run: the done was resent over a run hold while its head could not be read, so it joins that hold as is. */
export function holdDoneForTypecheckRun(this: HiveManager, cardId: string, done: HeldDone, head: string | undefined, run: TypecheckNoVerdict | undefined): void {
  this.loadPieceHeldDones();
  const prior = this.pieceHeldDones.get(cardId);
  const heldHead = run ? head : prior?.head;
  const runs = prior?.piece === 'typecheckRun' && prior.head === heldHead ? prior.typecheckRuns ?? [] : [];
  this.holdDoneForPiece(cardId, 'typecheckRun', done, heldHead);
  const held = this.pieceHeldDones.get(cardId)!;
  held.typecheckRuns = runs;
  // A run no newer than the last one on the hold is already counted there (ISO times sort as text).
  if (!run || (runs.length && run.endedAt <= runs[runs.length - 1].endedAt)) {
    held.nextAt = prior?.nextAt;
    this.savePieceHeldDones();
    return;
  }
  noteNoVerdict(this, cardId, held, head, run);
}

/** Whether a done held on its typecheck can replay. A typecheck hold (type errors) is checked again only on a new head;
 *  a typecheckRun hold also on the same head, once its wait is over. A head git cannot read (a broken or removed worktree)
 *  counts as a try with no verdict: a missing folder has no typecheck script, which take() would answer as a pass. */
export function typecheckPieceLanded(this: HiveManager, cardId: string, held: PieceHeldDone, worktree: string, head: string | undefined): boolean {
  const sameHead = head === held.head;
  if ((sameHead || !head) && held.piece === 'typecheck') return false;
  if ((sameHead || !head) && held.nextAt && Date.now() < Date.parse(held.nextAt)) return false;
  if (!head) {
    noteNoVerdict(this, cardId, held, undefined, noVerdict('not-started', `git could not read the head of worker worktree ${worktree}, so it is broken or removed.`, 0));
    return false;
  }
  const last = sameHead ? held.typecheckRuns?.[held.typecheckRuns.length - 1] : undefined;
  let verdict = this.doneTypechecks.take(worktree, head);
  // The run already counted on this hold: its wait is over, so ask for the next one.
  if (!verdict.pending && verdict.outcome === 'no-verdict' && verdict.endedAt === last?.endedAt) {
    this.doneTypechecks.forgetNoVerdict(worktree, head);
    verdict = this.doneTypechecks.take(worktree, head);
  }
  if (verdict.pending) return false;
  if (verdict.outcome === 'no-verdict') { noteNoVerdict(this, cardId, held, head, verdict); return false; }
  if (held.piece === 'typecheckRun') return true;
  held.head = head;
  return verdict.outcome === 'passed';
}
