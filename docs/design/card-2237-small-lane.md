# Card 2237 design: small lane after 2478 (bulbasaur, 12-09 CST)

Since card 2478 the pool claims one card per claim (poolAssignment.ts:114), so every small "batch" is the lead alone. The batch machinery from 2195 still runs and holds state across the merge. Round-5 redesign IS needed: merge-time triage, no state that outlives its merge.

## State table (HEAD 0f84cb1de)
| State | Set | Read | Cleared | Outlives merge? |
|---|---|---|---|---|
| smallBatchGreen (Map lead->ids, hive.ts:3067) | triageSmallDone :5842 | recordAutoMergeSuccessInner :5714, closeSmallAfterMerge :5885 | closeSmallAfterMerge :5886, holdSmallUntriaged :5798 (keyed by wakeCardsForDone[0], may miss) | yes: a triaged done that never merges keeps it; lost on restart |
| smallBatchHead (Map lead->sha, :3069) | :5843 | :5884 | :5887, :5799 | same |
| smallTriage (Map doneFile->running/done, :3065) | smallTriageWait :5786/:5789 | :5779 | route finally :3965 only when !pending | per done; ok |
| smallTriageBlocked (Map doneFile->reason, :3071) | :5787/:5788 | route :3908, :5795 | :3966 | per done; ok |
| lane field | campTools.ts:909 create | isSmallCard, cardSteps.ts:51, taskViews.ts:51, hive :5714/:5785/:5895 | taskPatch.ts:620 (null), :707 (escalate) | card data; fine |
| claimId/assignee (small code) | pool | smallBatchOf :5768 | triageSmallDone :5850 (assignee '') | n/a |

## Decision: delete the batch path, triage at merge time
- Remove smallBatchOf, smallTriageWait, triageSmallDone, holdSmallUntriaged, the four maps, the route-loop small branch (hive.ts:3907-3908, :3965-3966), dropCardCommits and cardsSharingCommits multi-card logic (smallBatch.ts keeps only a one-card red check), the unstarted reset, and test/small-batch-release-2195 (batch claim gone). Fix stale text: campTools.ts:152 LANE_SCHEMA, poolWakeRetry.ts:91 comment, smallBatch.ts header.
- A small done goes through the ordinary done/merge flow like any card. Only the close differs: closeSmallAfterMerge(card from result.cardId) computes its verdict from git at merge time: commits in result.before..result.head naming the card; none = held "no commit names the card"; red check on each card commit: its own test files (added or modified in that commit) run against the pre-merge tip (result.before); no before = held "merge base unknown". Every hold mails the Boss once (the existing inform). Nothing is remembered between done and merge, so restart needs no special case.
- Cost: a red-on-base check runs after merge, not before. A small card whose test is not red still merges (as any reviewed card would) but is not closed: the Boss gets the held inform. No commit rewriting by the harness.

## Findings
| # | Finding | Status | Action |
|---|---|---|---|
| 1 | taskViews held/batching count ignores startable filter | obsolete (2478 removed batching from views) | none |
| 2 | renderTaskView lacks batch config, nowMs | changed: nowMs declared, unused (taskViews.ts:30) | drop the unused nowMs param |
| 3 | createdAt -Infinity sort, never-timeout hold | obsolete (no hold/sort) | none |
| 4 | wantsTests false for small before explicit tests:true | applies (cardSteps.ts:51) | explicit boolean tests wins; small default stays off |
| 5 | unstarted lead neither held nor reported | applies (hive.ts:5849) | merge-time verdict holds it with a reason |
| 6 | auto-close trusts worker tokens.net | applies (hive.ts:5894) | policy below |
| 7 | wakeCardsForDone twice per small done | changed: memoized per msg (hive.ts:4997) | goes away with holdSmallUntriaged; no fix |
| 8 | lead/view/resolveDoneCard identity may differ | applies (:5783 vs :5797 vs result.cardId) | one identity: result.cardId of the merge; no other key exists after the delete |
| 9 | message-loop replay after a drop untested | applies | obsolete after delete (no replay, no drop); test asserts a small done is not held pending |
| 10 | unstarted reset assignee '' | applies (:5850) | reset path deleted |

## tokens.net trust policy
A worker claim can only make the close stricter. Auto-close needs the harness's own measurement of the merged diff (the deriveDoneTokens engine on before..head) to be lower or same, AND the card's tokens.net (if any) not higher, AND no netHigherHeld/approvalRequired. A diff the harness cannot price (wake, mail or nudge code, unmeasurable branch) is held for the Boss: such a card is not small.

## Card identity
The card is the merge result's cardId (the merge already bound it from typed cardId, subject or wake card). closeSmallAfterMerge uses only that; nothing else keys small state.

## Tests (step 2), one per row
- T1 wantsTests: small + tests:true -> tests step; small + unset -> none.
- T2 renderTaskView has no nowMs param (type) - skip, compile covers it.
- T3 merge-time close: small card, commit names it, test red on parent -> closed, no Boss mail, no map state (hive fields absent).
- T4 commit not red -> merged, not closed, one Boss inform with reason.
- T5 no commit names the card (unstarted) -> held with "no commit names the card".
- T6 tokens: worker "lower" but measured diff higher (or unpriceable wake code) -> held; worker "higher" with measured same -> held; both same -> closed.
- T7 restart between done and merge -> still closes (verdict from git).
- T8 small done is routed like any done: not left pending, no small-triage log, assignee untouched.
- Remove/adjust small-batch-*.test.cjs cases that pin the batch path.

## Token cost
No model turns, wakes or nudges added. Removes the "small batch not merged: triage did not finish" Boss mail path; adds none (held inform already existed). LANE_SCHEMA tool text shrinks. net: lower.

## Merge review round 2 (tepig, 12-09 CST)
| Review finding | Resolution | Test |
|---|---|---|
| T6 stubs measureMergeNet, so deriveRangeTokens/promptTextRangeDelta never run | real repos priced with no stub: plain diff same, shrunk template lower, grown template higher, wake file unpriceable; the close follows the measurement over a worker claim | T6 real, T6 real close |
| step 1 design has no artifact in the diff | this file | - |
| hive.ts requeuePoolCard / reclaimUnavailablePoolCards reset assignee '' | kept: '' is the pool's unassigned value. In a patch, undefined means "leave the field alone" (taskPatch.ts reassign check), so '' is what clears it; queuedPoolCard reads '' and undefined alike, and 13 pool tests pin ''. The 2195 unstarted reset the finding named is deleted | T10 |
| merge route to closeSmallAfterMerge and replay after a drop untested | recordAutoMergeSuccess drives the close; a replayed merge of a closed card is silent; a held head is written on the card ("Small close held @ <head>") so a replay, a restart included, does not mail the Boss again; one decision per card@head runs at a time | T9 route, T9 held replay |
| taskViews held/batching count, smallLane createdAt sort/timeout | obsolete: no batching view and no createdAt ordering remain (smallLane exports SMALL_LANE, isSmallCard, laneError only) | T11 |

## Gate regression check (2026-12-10)

The Camp gate named two regressions at 03affb740: `approved-merge.test.cjs` ("target moved, the picked tests run in a child
process...") and `session-card-2273.test.cjs` ("logCardSwitch skips pre-existing doing cards..."). Neither reproduces on this
branch: both pass alone, and the whole suite at 03affb740 on an otherwise idle box (private TMPDIR) reports
`# tests 6863  # pass 6857  # fail 0  # skipped 6`. If the gate fails them again, its failure output (assertion text, run
order, load) is what is needed to find the cause.
