# Card 3390: hand-offs leave doing (writers)

Scope after send-back 15: the writers only. Readers (closingTime, agentAtRest, freeWorkerFor, poolClaims,
unstartedTodoCardIds, stallLadder, jailAllow) are card task-20261213-3390-readers. Views (Blocked header, phone,
reply note) are card task-20261213-3390-views.

## Rule

A card handed off to the Boss or Lime (testsReady then:handoff, done awaiting review, merge suite, merge ask or close)
or parked by its worker is never stored with raw status doing, and it holds no pool claim. Every send-back ends every
Boss wait, merge ask included, and dismisses the ask's open question.

## Where it is enforced

One place: `writeTasks` (src/main/hiveRouting.ts) runs `settleHandoff` (src/shared/settleHandoff.ts) on every card
the write changes. Every writer funnels through it, so no writer can skip it. Rules, in order:

| rule | when | effect |
|---|---|---|
| b | card done, or no longer waiting | clear `handedOff` |
| a | doing and waiting on the Boss (`handedOffWait`) | status todo, `handedOff {at, by}` |
| a2 | waiting with no stamp | stamp `handedOff` |
| c | new review round, or a new then:handoff head | re-stamp `at` |
| d | assignee changed | `by: null` |
| e | left doing, waiting, or parked (`workerWait`), and not done | delete claimId, claimedAt, claimStartedAt |

`handedOffWait` is review or verifying, or an approveAction without `pendingRebase` (a rebase request is the
worker's own work). Rule e keeps a claimId that another open card shares: small batches share one claimId and
`smallBatchOf` groups by it. Each flip or release logs `handed-off-leaves-doing` with the waits.

## Send-backs

`endMergeAsk` (src/main/taskPatch.ts) clears approveAction and sets `dismissedAt` on the ask's open humanQA question.

- Boss task-patch to todo or doing without a new approveAction.
- `cardMove` (hiveRework.ts), except a rebase request that passes a new approveAction with pendingRebase: its
  question stays open.
- `buildReworkPatch` (applyRework).

## Writers covered (each driven by a test)

autoBlockOnDone (worker done), testsReady then:handoff, Boss merge ask, markVerifying, holdForBoss, worker park
(waitingOn), Boss todo/doing patch, cardMove, applyRework. Test: test/handed-off-leaves-doing-3390.test.cjs.

## Existing data

At startup (mainServices.ts), before migrateBackloggedDoingCards:

1. `migrateHandedOffDoingCards`: every open handed-off card that is doing, unstamped, or holding an unshared claim
   goes through writeTasks; `handedOff.at` is its prior updatedAt; a note says what changed. Idempotent.
2. `sweepOrphanedVerifying`: a stored `verifying` with no suite running after a restart becomes a Boss review
   (`review.requestedAt = verifying.since`), with a note.

## Kept behaviour

- `recordCardModelRun` binds a run to the card its agent handed off inside the run (`handedOffInRun`), since the
  card is no longer doing at the run's end.
- `restartPending` still counts a todo card with `verifying` as in flight.
- `workerHasBusyCards` exempts a done awaiting the Boss whatever its status, as it exempted the doing one before,
  so a hand-off does not make its worker look busy and requeue the worker's next card.

## Cost

No new model turns, wakes, mails, nudges or prompt text. Net same.
