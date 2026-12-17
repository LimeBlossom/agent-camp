# 869 Review column: what each card waits on

## Decision
Camp computes one `WaitReason` per Review-column card in main and ships it as a field on the card; renderer and phone only format it. The suite queue (`HiveManager.campSuiteJobs`) lives in main memory, so the renderer cannot compute it.

## Pure function (src/shared/reviewWait.ts)
`reviewWait(card, ledger, queue, ctx?) -> WaitReason | null` (null when the card is not in the Review column, using `cardColumnsOf`).
queue = read-only snapshot `{cardId?, branch, gtRepo?}[]` already in lane order (see below). No fs, git or process.

```
WaitReason =
  | {kind:'merge-suite', lane:'camp'|'gt', pos:number, of:number}
  | {kind:'reviewer', agent:string, reviewCard:string}
  | {kind:'boss-review'}
  | {kind:'merge-approval'}
  | {kind:'stranded', why:string, see:'task-20261214052744-858'}
```
`waitReasonLine(r)` is an exhaustive `switch` ending in `const _x: never = r`, so an unmapped kind fails to compile. Counts: `waitReasonCounts(reasons)` keyed by kind.

## Mapping (first match wins; only cards whose column is 'review')
1. `review.stage==='reviewer'` + `by`: its review card (`review.reviewCard`) is open in the ledger -> reviewer(by, reviewCard). Review card missing or done (the 94 stale stamps) -> stranded 'stale reviewer stamp'.
2. `review.stage==='no-reviewer'` -> stranded 'no reviewer seat'.
3. `review.stage==='merge-review'` (reviewer accepted, done held for the merge path): queued job for this card (`job.cardId===card.id`, else `cardForSuiteBranch` rule) -> merge-suite(lane=!!gtRepo, pos, of); `approvalRequired`/`approveAction` -> merge-approval; `bossTriage` -> boss-review; none of those -> stranded 'accepted, not queued'.
4. `review` with no `by` (requestedAt only) -> boss-review; a queued job beats it (merge-suite).
5. `approveAction` with no review stamp -> merge-approval.
6. Anything else in the column -> stranded 'no recorded waiter'. (`verifying` is column 'merging', not Review: out of scope.)
Position: take `campSuiteJobs` filtered to the card's lane and sort with the same rank `nextCampSuiteJob` uses (batch landing order, passed-over head, depended-on, priority, oldest). Extract that comparator from hiveMerge.ts into a pure read-only helper `suiteLaneOrder(jobs, ctx)` used by BOTH; `nextCampSuiteJob` still does its own splice and `passOver`, so queue order, batching and the gate do not change (a test pins that the pick equals element 0).

## Delivery
- Desktop: the tasks payload to the renderer gets `waitReason` per Review card (main computes with one ledger read + one queue snapshot per poll). TasksKanban copies it into its card type and renders one line under the title; stranded cards get a coral outline and a "stranded - see task-20261214052744-858" link. The Review header shows chips "<label> N" per reason, built from the same function. This extends the existing awaiting-close counts (`waitingCountsOver` in tasksFilter, card 3390-views) rather than a second counter; the Tasks view's filter keeps its WaitingOn type (lime|card|worker|progress) and the new enum is a refinement of 'review', named WaitReason to avoid the clash.
- Phone: phone.ts task rows get `waitReason` (kind + line); phonePage.ts renders the line, outlines stranded and counts per reason in the Review header, same strings from `waitReasonLine`.
- i18n: lines are English-only strings in shared code for the phone; the board uses i18n keys `kanban.wait*` (en, ar, zh-CN) with the same kinds.

## Stamp clearing (item 3)
Seam: `patchTask` (hiveTaskMessages.ts ~1202), the block that runs when a card first becomes done. Add a branch for `before.reviewOf`: parent = ledger card `reviewOf.card`; if parent open and `parent.review.reviewCard === id` and stage 'reviewer', patch parent `review: undefined`. Not cleared when the parent's stamp already moved on (merge-review stamp has no reviewCard, a newer round has a different reviewCard). The accept path replays `review.done`: the implement step must check the accept handler (hiveReview ~380-545) reads/rewrites the stamp before it closes the review card; if not, the clear is skipped while `review.done` is set and the handler's own clear stays authoritative. Log `review-stamp-cleared`.

## Tests (step 2, fakes only)
One per kind: merge-suite (incl. position/of in lane order, two lanes), reviewer, boss-review, merge-approval, stranded (stale stamp variant too). A compile-time exhaustive check (tsc type test on `never`). One stamp-clear test through patchTask on a fake store. Phone/board render tests assert the line and header counts from fixtures.

## Not touched
Queue order, batching, gate, rerouting (858 owns it; stranded only links), batch merges (931).

## Token cost
No new turns, wakes, mails or prompt text. Pure read-side computation per poll. Net: same.

## Stamp clear table (revised after design review)
Clear = drop only `review.by`, `review.stage`, `review.reviewCard`; keep `head`/`requestedAt` so the card falls back to boss-review. Guard everywhere: parent open AND `parent.review.reviewCard === closingCard.id`.

| State | Path | Test |
|---|---|---|
| Review card becomes done (parent stamp = this card) | patchTask first-done block, `before.reviewOf` | closing clears by/stage/reviewCard, keeps head/requestedAt |
| Review card becomes failed / declined / cancelled / reassigned-away (any terminal or non-open status) | same patchTask block, keyed on terminal status set, not only done | one test per status via table-driven fake |
| Review card deleted from the ledger | delete path calls the same helper `clearReviewerStampFor(parentId, reviewCardId)` | delete fake store, parent cleared |
| Round 1 card closes late after round 2 stamped a new reviewCard | guard `reviewCard === id` fails -> no-op | parent keeps round 2 stamp untouched |
| Parent stamp is merge-review (no reviewCard) or parent already done | guard fails -> no-op | stamp unchanged |
| Camp restart with existing stale stamps (the 94) | new startup sweep `clearDeadReviewerStamps` beside `clearStaleReviewHolds` (which skips by-stamps): stamp's reviewCard missing or terminal in the ledger -> same clear; idempotent; logs `review-stamp-cleared` | sweep fake ledger: dead/missing cleared, live kept, second run no-op |
| Stamp still dead between sweeps | wait-reason reads it as stranded 'stale reviewer stamp' (never hidden) | stranded test |
