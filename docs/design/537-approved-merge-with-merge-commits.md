# 537: an approved branch with merge commits lands when it merges cleanly

Card task-20261228060410-537. Lines are at 34a4a98e8.

## Fault
`landByCherryPick` (`src/main/approvedMerge.ts:609`) returns an exception as soon as merge-base..tip holds a merge commit.
The approval is spent and the Boss has to ask Lime again. Camp's log has 65 `approved-merge-exception` rows; 2 are this one
(`camp-merge-approvals-through-boss` and `wwr-vfx-r2-firedash-look`).

## The path, in order
Only a branch that does not fast-forward and holds a merge commit takes it. Every other branch keeps today's code.

| # | Step | Cost | Voided by | Why here |
|---|---|---|---|---|
| 1 | Existing checks: right branch checked out, fetched tip is the approved head, not landed yet, merge review clean | git reads | - | unchanged, before the split |
| 2 | Read `start` (target HEAD) and the approved patch ids of `start..tip`; on a retry they must equal the approved ones | git reads | a new tip | an unapproved tip must cost no gate run |
| 3 | Merge `start` and `tip` into an unreferenced commit M (`merge-tree --write-tree`, then `commit-tree` with parents `start`, `tip`, fixed identity and the tip's commit date, so the same pair always gives the same M) | git only, no checkout | the target moving | a conflict ends here, before any build |
| 4 | Refuse if an untracked file in the target checkout is in the way (existing check, on `start..M`) | git reads | - | it would fail step 8 after a full gate |
| 5 | Gated repo: rebuild its built files from M's source (`withBuiltFiles`), giving L. Otherwise L = M | up to one build | M changing | the gate must test the bytes that land |
| 6 | Run the project's gate on L against `start`; with no gate, the scoped tests in a scratch worktree at L | the long step | the target moving | last costly step |
| 7 | The proof below on L | git reads | - | last read-only check before the move |
| 8 | Under `withRepoMergeLock`: the approval still stands on the card (below), the checkout is still on the target and HEAD is still `start`, then `merge --ff-only L` | git, one card read | - | check and move under one lock, with no await between them |

Step 3 differs from the card's wording (open the scratch worktree, then merge in it) and gives the same tree. A WWR checkout takes
tens of seconds and git runs synchronously on the main thread here; the gate makes its own snapshot anyway. `chainGtCandidate`
(`gtMergeSuite.ts:328`) already builds batch candidates this way. The scratch worktree is opened only for the scoped tests.

## Outcomes

| What happened | Result | Who acts |
|---|---|---|
| green | `merged`, new `mode: 'merge'` | card closes, target pushed |
| conflict | `needs-rebase`, naming the files | worker |
| red gate, red scoped test, or merged source that does not compile | `needs-rebase` with the reason | worker |
| the target moved during the run | `exception` with `infra: 'git-race'` | nobody: the approval is kept and the infra scan merges again on the new tip |
| the gate could not judge (threw, timed out, or not ok with no failing test named) | `exception` with `infra: 'test-run'` | nobody: same retry |
| tip is not the approved work | `exception` | Boss |
| Boss held the card | `boss-held` | resumes when lifted; on a passed review, the Boss, then the next done |
| the card was reworked, closed, declined, reassigned or asked again during the run | `superseded`: one log row, nothing written to the card | nobody: the card already says what is next |

The target is untouched in every row but the first. The cherry-pick path sends a moved target to the worker; this one does not,
because nothing is wrong with the branch and a WWR gate is long enough for the target to move often. To make that rare, a gated run
holds its suite lane (`holdSuiteLaneFor`) until it lands or stops, so only a job already in flight can move the target. The existing
infra backoff and cap (48 attempts or 48 h, then the Boss) bound the retries.

The gate callback maps its own throws to the `test-run` row: `holdApprovedRun` turns a rejected promise into an exception with no
infra cause, which would spend the approval.

## The approval must still stand
A WWR gate is long enough for the card to change under it. The run remembers the approval it started for: the ask (`q`, `askedAt`),
`branch`, `head` and the send-back mark (`sendBackMark`). `approvalStillStands` reads the card from the ledger and wants it open, with
the same values. It runs under the lock just before the fast-forward, and again before a run that did not land is settled, so an old run
never clears or overwrites a newer approval. `mergeReviewPassedOnDone` passes the same check over `reviewPassed.head` and the mark.
A caller that passes no check is refused, as with the gate lookup.

A passed review has no approval from Lime to date a hold against, so there any Boss hold (`bossHeld`) stops the merge: asked when the
done arrives, on all three paths, and again before a run lands. It ends as a `review-passed-fallback` row; the hold and
`reviewPassed` stay, and a done after the hold is lifted merges.

The cherry-pick path has only the Boss hold check, so a rework or close during its tests can still land. The card keeps that path
unchanged; this is reported on the card.

## What lands is what was approved
Three facts, each checked:
1. **The tip is the approved work.** First attempt: `tip` is the approved head, or a head the gate resolved from it (existing check,
   :472). Retry: `tip` may be new, but its patch ids must equal the approved ones. `patchIds` gives a clean merge of the target no
   id and gives a merge with content of its own its sha, so equal ids mean the only difference is target commits.
2. **M adds nothing.** Its parents are exactly `start` and `tip`, and git wrote its tree without a conflict. No person or agent
   edits it.
3. **L adds only built files.** L is M, or one commit whose parent is M and whose changed paths are all in the repo's configured
   built files. Anything else is refused before step 8.

Limit, the same as today: patch ids leave out dll, pdb and exe files, so on a retry a changed binary is not seen by fact 1. The WWR
Core DLLs are covered by the rebuild; a third-party DLL is not.

## Stale WWR Core DLLs
A DLL can merge without a conflict when only one side rebuilt it, and then it lacks the other side's source. The gate does not trust
the merged copy. `withBuiltFiles` (`gateBuiltFiles.ts:225`) compares the DLLs and their sources (`Core/`, `Core.Dev/`, the build
script and props) between `start` and M. If any differ it builds both DLLs from M's source and commits them on top, and the gate runs
on that commit. If none differ, the target's own DLLs stand. Source that does not compile is `needs-rebase` with the compiler lines.

If both sides changed a DLL, git reports a conflict and the card's rule applies: `needs-rebase`. Rebuilding would settle that case
too, but it is outside this card.

## Code shape
- `landByMerge` beside `landByCherryPick`. The branch point is the line that refuses today.
- `attemptApprovedMerge` gets a gate lookup. It returns the project's gate, or null for a repo with none. If a caller passes no
  lookup, a branch with merges is refused, so a WWR branch cannot land on the empty scoped run ("no test files" counts as green).
- The hive supplies the lookup by matching `action.repo` to `ffRepoDeps().repos`: GT runs `withBuiltFiles` then `runGtGate`; Camp or
  a project with a `suite` runs `campSuiteRunner` under `laneSuiteRun`. Both go through `gateRunOutsideQueue`, as
  `hiveAutoMerge.ts:314` does. `mergeApprovedCard` and `mergeReviewPassedOnDone` both pass it.
- `mode: 'merge'` gets its own words in the note, the Boss mail and the worker mail. It is not `picked` at closeout: the tip is an
  ancestor of the target, so the ordinary merged check cleans up.

## States
Every state the merge path stores or reads, with how it ends.

| State | Path | Test |
|---|---|---|
| target HEAD | moved only by the locked fast-forward to the gated commit L, and only while the approval that started the run still stands (step 8) | clean merge lands with parents start and approved tip |
| target HEAD, moved during the run | read before the run and again under the lock; differs: nothing moves | target moves during the run, also to a commit the branch already holds |
| target HEAD, card changed during the run | under the same lock the card is read again: rework, close, decline, reassign or a new ask ends the run as `superseded`; a Boss hold ends it as `boss-held`; nothing moves | one test per case (rework, close, decline, reassign, new ask, hold) with a green gate: target unchanged |
| bossTriage on a passed review | any hold ends the attempt before the gate, or the run under the lock; nothing moves, the hold and reviewPassed stay | test/approved-merge-commits-passed-hold.test.cjs: hold during the gate, then a done after it is lifted lands; hold before the done on the merge, cherry-pick and fast-forward paths |
| approveAction, cleared | landed or refused: settleApprovedMerge. Boss rework or send-back: endMergeAsk. Decline: moved to spentApproveAction. Reassign: branchesFollowHolder takes the branch off the action when the ledger is written, so it no longer stands. Reopen of a closed card: hiveTaskMessages. All existing; the merge path adds no clearer | clean merge closes the card; unapproved tip refused; rework, decline and reassign each followed by a scan and a resume pass: no gate run |
| approveAction on a closed card | may stay stored; both retry scans skip status done, and step 8 refuses it | card closed with infraHold set: scan and resume start no run, target unchanged |
| approveAction, replaced mid-run | a `superseded` run writes nothing to the card (no clear, no infraHold, no rebase request, no mail) and frees its approvedMergeTries key | new ask approved mid-run, old run green, red and throwing: the new approval is intact and lands on the next pass |
| approveAction.infraHold | set (git-race, test-run) on a moved target or a gate that could not judge; cleared when a retry lands; goes with approveAction in every clear above | moved target and throwing gate keep the approval, and the retry lands |
| approveAction.pendingRebase | set on a conflict or red run; read on the retry; lives inside approveAction, so it goes with it on landing, rework, decline and refusal. A fresh ask, with or without a rework before it, replaces the whole approveAction (taskPatchAppends:152, releaseHeldAsk, settleHeldAsk): pendingRebase is not an ask key and is never copied from the old action, so the new head is judged as a first attempt. Only a harness re-ask of the same head (reviewWaitRoute:181, :379) keeps it: same approved work | conflict and red run set it; retry with a clean target merge lands, other content is refused; red run, Boss rework, new head approved: the new head lands and is never compared with the old ids; red run, no rework, the holder adds a fixing commit and asks again, once posted at once and once as a held ask released after review: the stored approveAction has no pendingRebase and the new head lands on Lime's yes |
| approvedRuns (memory) | set while the gate runs, deleted when it settles, whatever the outcome | a green, red, throwing and superseded run each free the repo |
| approval waiting behind approvedRuns | nothing is queued in memory: resumeApprovedMerges reads the card again on a later pass, so a reworked, closed, held or declined card is dropped there. A first yes given while the repo is busy records nothing and is asked for again (today's rule) | recorded approval on a busy repo lands after the run settles; the same card reworked, closed or held meanwhile does not |
| suite lane hold (memory) | taken when a gated run starts, released when it lands, stops, is superseded or throws | a queued job starts after a green, red, superseded and throwing gate |
| gateResolutions | written by withBuiltFiles; never a tip to land on its own. Each attempt makes M again from the current start and tip, then reuses a stored build only when it was made with the same build setting (files, sources, command) in both cases: (a) same tip, same start and a diff from M in built files only; (b) its source tree hash equals M's. A changed setting or anything else is built again. Stale rows are inert and the list keeps 5 | rebuilt commit lands; any other changed path is refused; red run, then target moves with new Core source: the retry builds again and the landed DLL is from the new source; moved target without source change reuses the build; the same moved target with the build command changed in the setting builds again, and the landed DLL is from the new command; same for an unmoved target |
| scratch worktree | opened for scoped tests only, removed on every outcome | no worktree left after green, red, conflict and superseded |
| restart mid-run, no infraHold | memory is gone, target untouched, approveAction still on the card: resumeApprovedMerges at startup runs it again from step 1 | new hive on the same root mid-gate: one new run, then it lands |
| restart mid-run, infraHold kind tests-pending | retryInfraHolds sees no run in flight and starts a new attempt | same, with a held retry in flight |
| restart mid-run, pendingRebase | doneAt was stamped before the run, so the resume treats it as approved and compares patch ids again | same, after a rebase done |
| restart after the fast-forward, before the card is written | step 1 finds the tip in the target: `already-merged`, which pushes, closes the card, mails and clears approveAction | target at L, approveAction still set: resume closes the card, pushes once, one merge mail, no gate run |
| restart, scratch worktree | pruneApprovedScratch at startup removes one whose Camp is gone | a leftover merge scratch of a dead pid is removed, a live one kept |
| restart, suite lane hold and approvedRuns | not stored, so nothing to clear | covered by the mid-run restart test: a queued job on the new hive starts |

## Tests (step 2)
The States table's Test column adds to this list.

1. Clean merge branch, target moved: lands; the target head has parents `start` and the approved tip; card done; no rebase asked.
2. Conflict: `needs-rebase` names the file; target unchanged; no gate or test ran.
3. Red scoped test: `needs-rebase`; target unchanged.
4. Tip with work past the approved head: refused on the first attempt and on a retry; target unchanged; no gate ran. A retry whose
   only addition is a clean target merge lands.
5. Target moves during the run: target stays at the other commit, approval kept with cause `git-race`, no worker mailed. Also when it
   moves to a commit the branch already holds, which `--ff-only` alone would accept.
6. Gated repo: the gate gets base `start` and the commit that lands; red leaves the target; a throw keeps the approval.
7. Built files: a rebuilt commit lands; a gate result that changes any other path is refused.
8. No gate lookup: a branch with merges is refused. Both hive callers pass one.
9. Order: refused tip, then conflict, then untracked file, each with zero gate runs.
10. A branch without merge commits still cherry-picks (existing tests stay green).

## Token cost
Removes, per blocked approval: one Boss exception mail, the Boss turn that reads it, and a second ask on Lime's phone. Adds no session,
wake or prompt text; a landing sends the Boss the one mail a cherry-pick landing sends now. net: lower, because an approval that used
to come back now ends in a merge.
