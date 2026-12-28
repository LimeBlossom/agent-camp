# 453b: stranded-review edge cases

Builds on 453 (settleDeadReview, hiveContext.ts; helper in shared/reviewWait.ts). One production change: deleteTask (T4b).
Each row is a test in test/dead-review-record-453.test.cjs.

## Guard order ("G0")
Fixed order in hive.settleDeadReview, stated here so tests can name it:
1. closing / verdictInFlight guard (a close of another review card, or a verdict being applied, settles nothing);
2. helper none-guards (source missing, status done or review-terminal, reviewPassed, stage not reviewer, live review card);
3. tip-head check (a verdict whose head is not the branch tip becomes reissue);
4. no-seat guard (reissue with no reviewer returns none; routeReviewWait leaves the card waiting for a reviewer, stage no-reviewer, with no Lime ask);
5. apply (accept, send_back) or reissue.

## Rows
- T2b-done: a source with status done (merged) and a stale reviewer record: step 2 returns none. No review card opened,
  no stamp or report touched by settle, no review-dead-settled log. (Existing T2b is the no-seat case; the new test is named T2c to avoid the collision.)
- T3f: a source parked by done-auto-block (status blocked, review.done held, reviewer stage, review card gone): not
  terminal, so it settles. Stored verdict at the tip head applies; otherwise reissue for the held done. The parked
  marker is not cleared by settle.
- T3c: reissue is tied to the source's current state. The new review card's reviewOf.head is the branch tip (not the stale
  record head), its stored done is review.done, and the record's review.head and reviewCard point at the new card.
- T4: hive.deleteTask on a review card clears the parent's stamp (clearReviewerStampFor) when the parent is open, not
  passed, stampNeeded false and reviewCard matches; it leaves a done parent, a passed parent and another card's stamp alone.
  Goes through real deleteTask, not a source grep.

- T3g: parked source (blocked, held review.done) with a dead review card and NO reviewer seat: settle returns none at
  step 4, the close fallback runs clearReviewerStampFor. clearStamp drops only by, stage and reviewCard and keeps
  review.done, so the held done survives into the no-reviewer wait. Test asserts review.done is still held and the stamp is gone.
- T4b: hive.deleteTask on the review card of a parked source (blocked, held review.done) with a seated reviewer: deleteTask
  settles the record before clearing the stamp, so the held done is reissued to the seated reviewer at the stored head
  (status stays blocked, no Lime ask). Before 23404bfe8 the stamp was cleared and the done stranded.
- T4c: same delete with NO seat: settle returns none at step 4, deleteTask falls through to clearReviewerStampFor, review.done
  is kept and revalidateReviewWait leaves the card waiting for a reviewer.
- T4d: a blocked source with NO held done: the settle is skipped (guard requires review.done), the stamp is cleared as before,
  no review card opens.

## Token cost
No new sessions, wakes, mails or nudges; one deleteTask branch only. net: same.
## Revised table (round 3: held-done outcome stated per delete/no-seat row)

| State | Path | Test |
|---|---|---|
| source done (merged), stale reviewer record | G0 step 2 none; nothing opened, stamped or logged | T2c |
| parked source (blocked, done-auto-block), held review.done, review card closed, seat present | settle: stored verdict at tip head applies, else step 5 reissue for held done at tip head; parked marker kept | T3f |
| parked source, held done, review card closed, NO seat | settle none at step 4; close fallback clearReviewerStampFor drops by/stage/reviewCard only, review.done kept; revalidate then routeReviewWait(auto-merge-refused) parks it (stage no-reviewer, head and done kept) | T3g asserts review.done held AND revalidate returns a route (not undefined) with review-wait-revalidated logged |
| reissue head/done/record | step 5 reissue: tip head wins, done = review.done, record reviewCard = new card | T3c |
| review card deleted, plain open source | deleteTask -> clearReviewerStampFor clears stamp | T4 (real deleteTask) |
| review card DELETED on parked source, held done, seat present | deleteTask settles first (step 5 reissue), so a new review card opens at the stored head for the held done; status stays blocked, no Lime ask | T4b |
| review card DELETED on parked source, held done, NO seat | settle none at step 4; clearReviewerStampFor; review.done kept; revalidate returns awaiting-reviewer | T4c |
| review card DELETED on blocked source, no held done | settle skipped; stamp cleared; no new card | T4d |

Not lost: every held-done path ends in a reissued review card (T3f, T3c, T4b) or in routeReviewWait with review.done kept (T3g, T4c).
