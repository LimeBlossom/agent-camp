# Card 3523: workers do not keep cards after hand-off

Lime 12-09: "I don't expect agents to hold on to cards after they've touched them. They should go back into the
pool to be distributed." Builds on 3390 (src/shared/settleHandoff.ts, run by writeTasks on every changed card).

## Rule

Rule e of settleHandoff (a card left doing, waits on the Boss, or is parked) releases the assignee with the claim, in
the same write: `assignee: ''`, `assignment: 'pool'`. The author is kept in `handedOff.by` (Boss waits only; a
park has no handedOff). Whatever comes next is a pool card; `preferredAssignee` is set to the author on a send-back
when none is set, a hint the pool reads only when that worker is free and eligible, never a hold.

A small batch member keeps its shared claimId (3390 rule e) but still loses its assignee.

Parks are the exception to "whatever comes next is a pool card": when a park ends, however it was lifted, the write
gives the card back to the worker who parked it (`releasedBy`, `returnAnsweredParks` in writeTasks). A parker on another
card has it held for `PARK_RETURN_RESERVE_MS` (`preferredUntil`), then the pool may have it; a held, archived or
switched-off parker holds nothing. Routing wins over the return: a parked card that gets a hint for another worker, or
stops being a pool card, is not given back (a hint left from before the park is dropped when the card is released).
The parker may also patch its own parked card while the park is open, or while the card is held for it.

## State | path | test

| state | path | test |
|---|---|---|
| worker done awaiting review (autoBlockOnDone) | settleHandoff rule e (writeTasks) | H1: a worker done clears the assignee in the write that leaves doing; handedOff.by keeps the author |
| testsReady then:handoff | taskPatch withAppends, then settleHandoff | H2: a testsReady hand-off drops the author's open-card count by one and the pool claims the card for a different worker once the Boss wait ends |
| merge ask, merge suite (markVerifying), close not merged (holdForBoss) | settleHandoff rule e | H3: the merge ask, markVerifying and holdForBoss each clear the assignee in the write that leaves doing |
| worker park (waitingOn) | settleHandoff rule e; planPoolClaim skips workerWait | H4: a worker park clears the assignee; the pool skips the parked card, and the lifted park gives it back to the parker |
| unassigned card waiting on the Boss | planPoolClaim skips doneAwaitsBoss | P1: the pool never claims an unassigned card that waits on the Boss (review, verifying, merge ask) |
| send-back by message (applyRework, buildReworkPatch) | owner = assignee, else handedOff.by; pool requeue, preferredAssignee hint | S1: applyRework to the author of a handed-off card is accepted; the card goes back to the pool unassigned with the author as a hint |
| send-back by cardMove | no assignee is not a refusal when handedOff.by names the author | S2: cardMove on a handed-off card with no assignee sends it back to the pool unassigned |
| Boss task-patch todo (taskPatch send-back) | ends the wait (3390), card stays unassigned pool | S3: a Boss task-patch todo on a handed-off card ends the wait and leaves it a claimable pool card |
| handedOff.by attribution | rule a2/c stamp by from the stored assignee, not the cleared one; rule d only on a new non-empty assignee | A1: handedOff.by keeps the author through later writes and a run still binds the hand-off to its author |
| held done (base check) | replayHeldDones: stale only when another agent holds the card | D1: a done held during the base check replays for its author after the hand-off cleared the assignee |
| migration | migrateHandedOffDoingCards also clears the assignee of stored open handed-off and parked cards | M1: migrateHandedOffDoingCards clears the assignee of stored handed-off and parked cards, keeps by, notes it; idempotent |

Test file: test/handoff-releases-assignee-3523.test.cjs.

## Attribution and held dones

- `handedOff.by` is taken from the card before the write (its assignee), so clearing the assignee in the same write
  does not null it. Rule d nulls it only when a different agent becomes the assignee while the card waits.
  `handedOffInRun` (model-run binding) keeps working from `by`.
- A held done is stale when the card's owner (`assignee || handedOff.by`) is no longer its sender: a reassigned
  card, or one reclaimed to the pool with no hand-off.
- `buildReworkPatch` and `cardMove` take the owner from `assignee || handedOff.by`; escalation reads the
  author's model as before. The refusal "card is not the recipient's" still fires for any other recipient.
- `cardWorkHead` / `sentBackHead` (2450) are card fields, so a new worker on the card is still refused a done at
  a rejected head.

## Migration

`migrateHandedOffDoingCards` (startup, before migrateBackloggedDoingCards) also takes every open card that waits on
the Boss or is parked and still has an assignee: assignee cleared, `assignment: 'pool'`, `handedOff.by` kept (or
stamped from the old assignee), note "3523: hand-off released <agent>". Idempotent.

## Boundaries

No change to review, merge or close gate rules. A worker's own task-patch on a card it no longer holds is refused
as today (taskPatch ownership check). A human answer on a released card reaches the Boss while its done still awaits
the Boss; otherwise the card goes back to the pool with the Q&A in its notes and its author preferred.

## Implementation notes

- Only a card the pool could claim is released (project set, generic step kinds, no network allow list); any other
  keeps its worker, since nobody would pick it up.
- `cardOwner(card)` (`assignee || handedOff.by`) replaces `assignee` wherever the code means "the worker this card
  belongs to": auto-merge, merge asks, model runs, rework targets, review accepts, suite landing, held dones, infra
  holds, idle close (mainNudges), size skips, takeover branch drops and the done ledger index.
- When a released card's wait ends, rule b moves the author to `preferredAssignee` (if unset); the next hand-off
  stamps it back as `handedOff.by`, and the done ledger index still finds the card for that author's fresh done.
- Closing a released card (status done) puts the author back as assignee, so done cards stay attributed and the
  Boss close merge (`cardAuthor`) merges the author's branch.
- A Boss `doing` patch on a released card becomes a todo send-back with the author preferred. A rebase request
  (cardMove with a new approveAction) goes back to the author, who alone can answer the open merge ask. A rework the
  pool would refuse goes back to the author.
- `queuedPoolCard` skips cards whose done awaits the Boss; `clearStaleReviewHolds` skips owned cards; parked
  (`workerWait`) cards are not claimable.

## Cost

No new model turns, wakes, mails, nudges or prompt text. Net same (fewer held sessions can only lower it).

## Review send-back 1 (12-14)

- The startup migration (migrateHandedOffDoingCards) now applies the same check as rule e (poolReleasable, poolWorkError
  without the waiting card's merge ask and passed review): a card with no project, a chosen-worker step or netAllow keeps
  its worker. Test M2.
- Rule e records the worker it released the card from as releasedBy. cardAuthor is cardOwner, else releasedBy, and never
  the preferredAssignee hint, so a Boss close of a never-worked pool card with a hint stamps no assignee and runs no close
  merge (as before 3523). The a2/c stamp fallback and the done ledger index use releasedBy too. Tests C1, C2.

## Review send-back 2

- Rule e moves a parked `doing` card to `todo` in the write that releases its worker; the migration does the same and drops the stored claim fields of a waiting or parked card (tests H5, M3).
- JSDoc for `cardOwner` and `releasedByOf` now sits above its own function; hiveRouting.ts statements split.
- Test assertions tightened: an open hand-off asserts `!assignee` and `handedOff.by === 'w1'` (pool-off-owner-requeue). The two approved-merge cases end `done`, where a closed card gets its author back as assignee and drops handedOff, so they assert `assignee === 'w1'` and `handedOff === undefined` exactly.
