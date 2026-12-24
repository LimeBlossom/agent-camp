/**
 * Decline mail and the known-red guidance for the harness fast-forward merge (moved out of harnessFfMerge.ts to keep it under the line ceiling; no behavior change).
 */
import { join } from 'node:path';
import type { CampSuitePlan } from './campMergeSuite';
import type { RepoKind } from './harnessFfMergeRepo';

/** A merge never passes with known red tests (Lime, card 1962): the refusal names the failing tests and sends the card to wait on a fix card. */
export function knownRedGuidance(reason: string, failing: readonly string[], redOnTarget: readonly string[] = []): string {
  const named = failing.length ? ` Failing tests: ${failing.join(', ')}.` : '';
  if (!redOnTarget.length) {
    return `${reason}${named} No merge passes with red tests. Camp filed no fix card because these tests are not red on the target: your change may have broken them. Fix your change, or name the card that fixes them and set dependsOn on it yourself.`;
  }
  return `${reason}${named} No merge passes with known red tests: Camp filed a card that fixes them (root cause step first) and set dependsOn on it for this card, so it waits for that fix and merges after it lands.`;
}

/** Why a gate declined the merge; picks what the worker is told to do. */
export type DeclineCause = 'fetch' | 'tests' | 'camp-suite' | 'diverged' | 'status' | 'dirty' | 'merge';

export interface QueuedCampSuite extends CampSuitePlan {
  target: string;
  branch: string;
  worktree: string;
  /** Set for a WWR merge: the job runs the WWR gate (Core fast, compile, EditMode), not the Camp node suite. */
  kind?: 'GT';
}

/** The repos whose merges Camp tests itself instead of reading the worker's test line. */
export function campRunsSuite(kind: RepoKind): boolean {
  return kind === 'Camp' || kind === 'GT';
}

export const ACCEPTED_TEST_LINES =
  "paste the NUnit '<test-run ... result=\"Passed\" ... failed=\"0\">' line, the node summary as '# pass N' and '# fail 0' lines that each start a line, or 'N passed, 0 failed'";

/** The mail a worker gets when its done-merge is declined, worded for the gate that declined it. */
export function declineMail(d: { cause: DeclineCause; branch: string; target: string; reason: string; cardId?: string }): { subject: string; body: string } {
  const card = d.cardId ? ` for ${d.cardId}` : '';
  switch (d.cause) {
    case 'diverged':
      return {
        subject: `Rebuild on top of ${d.target} and report again${card}`,
        body: `Branch ${d.branch} could not be fast-forward merged into ${d.target}: ${d.reason}. Please rebuild on top of ${d.target} and report again.`
      };
    case 'tests':
      return /^tests failed\b/i.test(d.reason)
        ? {
            subject: `Tests failed on ${d.branch}: fix and report again${card}`,
            body: `${d.branch} was not merged into ${d.target}: ${d.reason}. The last test summary in your done decides; fix the failures, rerun, and send a fresh done whose final summary is green. Accepted formats: ${ACCEPTED_TEST_LINES}.`
          }
        : {
            subject: `Done needs a verbatim test result line${card}`,
            body: `${d.branch} was not merged into ${d.target}: ${d.reason}. Your branch needs no change; send a fresh done that includes a verbatim test result line. Accepted formats: ${ACCEPTED_TEST_LINES}.`
          };
    case 'dirty':
      return {
        subject: `${d.target} main tree has uncommitted edits; ${d.branch} not merged${card}`,
        body: `${d.branch} was not merged into ${d.target}: the main tree has uncommitted edits to files your branch changes (${d.reason}). Your branch needs no change and the card is back on your list; send a fresh done and the harness retries the merge (tell the Boss if it fails the same way).`
      };
    case 'camp-suite':
      return {
        subject: `Camp full-suite check declined ${d.branch}${card}`,
        body: `${d.branch} was not merged into ${d.target}. ${d.reason}`
      };
    case 'fetch':
      return {
        subject: `Could not fetch ${d.branch}; check the branch and worktree in your done${card}`,
        body: `${d.branch} was not merged into ${d.target}: ${d.reason}. Check that the done names the branch and its worktree path exactly, then send a fresh done.`
      };
    case 'status':
    case 'merge':
      return {
        subject: `Merge of ${d.branch} failed in the main tree${card}`,
        body: `${d.branch} was not merged into ${d.target}: ${d.reason}. This is a main-tree problem, not your branch, and the card is back on your list; send a fresh done and the harness retries the merge (tell the Boss if it fails the same way).`
      };
  }
}

