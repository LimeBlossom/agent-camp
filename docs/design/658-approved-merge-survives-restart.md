# 658 An approved merge survives a Camp restart

## Decision
The card is the record of Lime's yes. `liveMergeApproval(card)` (src/shared/liveApproval.ts) derives "approved, not landed" from `limeApproval`, `approveAction` and the answered ask; no field is added. Every startup sweep that would move such a card asks it first, and `resumeApprovedMerges` lands the card.

## Why the merge waited at all
The done path skips the merge review for a head the reviewer accepted (hiveAutoMerge). The approve path read only the merge review's own record, so an accepted head with no stored run waited for a second review. `mergeReviewLookup` now applies the same skip. The game-writing gate still runs with the card's kept, cut and accepted wording, as on the done path. A blocking finding on the head or on the accepted head still blocks, and a wording question holds the merge until it is answered.

## Order of the path
1. Lime answers: `limeApproval` is written before any route, so nothing later can lose it.
2. Busy repo, then merge review, then tests, then the merge. A check whose failure voids the later ones comes first.
3. On quit, the waits (`reviewWaits`, `unrunnableReviews`, `approvedRuns`) are lost by design. The card is not.
4. On start: the sweeps skip a live approval, `resumeReviewWaits` replays accepted dones, then `resumeApprovedMerges` takes what is left. The order matters: a replayed done lands its own card.
5. The credits job timer repeats step 4's last part, so a card behind a busy repo is taken by a later pass.

## States
Tests are in test/approved-merge-resume-658.test.cjs (approve), test/approved-merge-resume-658-restart.test.cjs, test/approved-merge-resume-658-edges.test.cjs (what ends an approval, second passes) and test/approved-merge-resume-658-holds.test.cjs (Boss holds, owed rebases).

| State | Path | Test |
|---|---|---|
| Approve, reviewer accepted this head | merges, logs auto-merge-review-skipped | approve on an accepted head merges without a merge review |
| Approve, rebase of the accepted head with the same patches | merges | approve on a rebase of the accepted head, same patches... |
| Approve, accepted head has a blocking finding | goes back to the worker | an unresolved blocking finding...; a blocking writing finding... |
| Approve, accepted head was sent back since | waits on its merge review | an accept of a head that was sent back since... |
| Approve, accepted head adds only exempt labels | merges | approve on an accepted head that adds only an exempt label merges |
| Approve, accepted head still has wording Lime cut | goes back to the worker | approve on an accepted head that still has wording Lime cut... |
| Approve, accepted head adds unrequested wording | held on `playerTextHold`; a keep lets resume land it | unrequested wording on an approved head... |
| The same, and Lime answers cut | goes back to the worker, the approval action ends | a cut on an approved head... |
| Approve, a skill load could not be verified | held on `writingLoadHold`, across a restart; the Boss's accept lets resume land it | an unverified skill load holds an approved merge... |
| Restart, approved card stored blocked | the migration leaves it alone | the migration leaves an approved merge alone... |
| Restart, notes mention an ask | no boss triage | an approved merge whose notes mention an ask... |
| Restart, an older build already marked it legacy-review | not routed to the worker | a card an older build already marked legacy-review... |
| Restart, accepted pool card with no assignee | not requeued | an approved, accepted pool card... |
| Resume, review settled clean | merges, no ask, no Boss mail | a merge waiting at quit lands after the restart... |
| Resume, review died with the process | review runs once, then merges | a review that died with the old process... |
| Resume, merged but the ledger refused the close | one attempt per process | a merge that could not close its card... |
| Resume, rebase with the same patches | the head is re-pinned, merges | resume re-pins a rebase... |
| Approve, a commit or a rebase that changes patches after the accept | waits on its merge review, no skip | a commit added after the accept still gets a merge review; a rebase that changes the patches after the accept... |
| Approve, a merge commit after the accept | waits on its merge review when the merge has content of its own: `patchIds` names such a merge by its sha, so no other head equals it. A clean merge of the target keeps the review | a merge commit added after the accept still gets a merge review |
| A rebase request answered with a merge commit that has content of its own | the earlier review does not stand for it | a rebase answered with a merge commit does not stand on the earlier review |
| A send-back after the approval | `endMergeAsk` removes `approveAction`: ended | a send-back after the approval ends it... |
| A send-back after a yes to "an accept merges" | the old head is sent back, so its accept is dropped | a send-back after a yes to "an accept merges"... |
| Closed (which is how a card is cancelled) | not landed while closed | a closed or shelved card is not landed |
| Reopened after that close, same head (kanban or Boss) | `patchTask` removes `approveAction`: ended | reopening a closed approved card ends the approval... |
| Shelved | not landed while shelved | a closed or shelved card is not landed; only an approval that still stands is live |
| Reassigned to another worker | the takeover removes the old worker's branch from the action (existing rule): ended, no attempt | a reassignment ends the approval...; only an approval that still stands is live |
| Resume pass while this process already has the merge (Lime's approve, or an earlier pass) | `approvedMergeTries`, `approvedRuns` and `reviewWaits` skip it | a resume pass over a merge already waiting...; a review that died with the old process... |
| Resume pass while an accept is being replayed | `replayedReviewDones` skips it | a resume pass leaves a card whose accept is being replayed... |
| Resume, conflict | `pendingRebase`: not live while the worker owes the rebase; one request | a resume that hits a conflict asks for one rebase... |
| Resume, blocking review verdict | sent back once, `approveAction` removed: ended | a resume with a blocking verdict sends the card back once... |
| Resume, new commit after the approval | refused once, `approveAction` removed: ended; a second pass sends no mail and logs no refusal | resume does not merge a commit added after the approval (asserts the action is gone and the second pass does nothing) |
| Resume, infrastructure failure | held with `infraHold`; resume leaves it to `retryInfraHolds`, which lands it once the cause clears, with no new ask or requeue | resume does not merge past a red preflight; a red preflight that recovers is landed by the infra scan... |
| Newer ask, a no, a later Boss hold, a higher token net | not live, nothing resumes | only an approval that still stands is live |
| Accept after the restart, approval recorded before it | the accept's replay merges | an accept after the restart merges... |
| Accept after a yes to "an accept merges" | the accept records the approval, then merges | a yes to "an accept merges"... |
| The cost moved since that yes, or the answer was no | Lime is asked | the accept still asks when the cost moved... |
| Startup and the credits timer, approval live | `startCreditsJobBroker` runs `resumeApprovedMerges` after the replays, then on each timer pass | startup runs the resume after the replays, and the credits timer repeats it |
| The Boss holds the card after the approval (`bossTriage`), the reviewer's needs_boss included | the approval stays, neither the resume nor the infra retry merges; a reason Camp could route is not routed | needs_boss after Lime approved...; an infra-held retry... waits out a Boss hold too |
| The Boss lifts that hold | the next pass merges; the needs_boss mail says so | the Boss lifts the hold... and the approved merge lands |
| A Boss hold set while the merge review runs | the retry lands nothing and hands the merge to the resume (`leaveBossHeld`) | a Boss hold set while the merge review runs... |
| A Boss hold set while the cherry-pick tests run | the tested commits stay off the target | a Boss hold set while the cherry-pick tests run... |
| A Boss hold on an infra-held merge | the infra hold goes, so its cap cannot drop the approval; the resume owns the merge | a Boss hold longer than the infra cap... |
| A Boss hold, then the reviewer accepts | the replay is cancelled (`cancelMergeForSendBack`); the resume merges after the lift | the reviewer accepts an approved card the Boss holds... |
| A Boss hold, then the merge settles any way but merged (red run, exception, infra failure, rebase timeout) | `settleApprovedMerge` takes none of it: no rebase request, card move or worker mail, the approval stays; commits already landed settle as merged. A rebase timeout arms again | `... under a Boss hold...`, one row per outcome |
| Triage the older builds' migration wrote (`lime-ask-note`, or no reason) | not a hold, merges | the migration's triage... does not hold an approved merge |
| The rebase done arrived, then Camp quit during its tests or review | `pendingRebase.doneAt` makes the approval live again and ends the rebase timeout; resume merges | a restart after the rebase done... |

## Not changed
- How approvals are asked and answered.
- A rebase request with no done yet still waits on the worker and its timer.
- A new commit the reviewer accepts after the approval merges under the existing card 3961 rule.
- A gate Unity request a restarted Camp left behind belongs to task-20261222173916-716.
