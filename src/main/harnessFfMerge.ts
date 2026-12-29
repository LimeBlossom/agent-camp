import { removeTreeSync } from './removeTree';
import { gateTargetUpstream, type UpstreamGateDeps } from './targetUpstream';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campTempDir } from './campTempDir';
import { mergeRepoProblem, projectForKind } from './workspacePaths';
import { landAndPush, type LandDeps, type LandOutcome } from './mergeLandPush';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { mergesOf } from './reviewVerdicts';
import { isArtWorkKind } from '../shared/workKind';
import { type VisualCarry, cardNeedsVisualVerdict, hasValidVisualPass, noVisualVerdictInstruction, resolveBranchTipSha } from './visualVerdict';
import { cardSteps, isVisualGate } from '../shared/cardSteps';
import { cardOwner } from '../shared/settleHandoff';
import { netHigherApproved, netHigherVerdict } from './taskPatch';
import { PENDING_GATE_RE, hasPendingGate } from './taskPatchShared';
import { isReviewerAskText } from '../shared/bossHold';
import { retireAsk } from './limeFailedAsk';
import type { HiveTask } from './hiveTypes';
import { tokensError, tokensHasApproval, type TokensField } from '../shared/closeFields';
import { peekRenderedPromptChars, prewarmRenderedPrompt } from './promptRender';
import { addsNothingPastApproval, deriveDiffTokens, diffChangesWakeCode, harnessDerivedTokens, promptTextDelta, renderBrokenByBranch } from './promptPricing';
import { limeApprovalCovers } from './approvedMerge';
import { latestVisualAnswer, visualAnswerApproves } from '../shared/visualAsk';
import { compareRebase, holdsUnseenCommit, orderedPatchIds } from './cleanRebase';
import { cardBase, cardRevs } from './cardRange';
import { GATE_REBASE, GATE_REBASE_ARGS, gateOriginsOf, gateResolutionsOf } from './gateResolution';
import { doneBranchClaims, doneMessageText, resolveDoneCard } from './doneCard';
import type { CampSuiteEvidence, CampSuitePlan } from './campMergeSuite';
import { listAiTrailerCommits } from './mergePreflight';
import { runThroughWorktreeRace } from './gitWorktreeRace';
import { fetchTip } from './gitFetchTip';
import { withRepoMergeLock } from './repoMergeLock';
import { claudeMergeRefusal } from './cardRepoWork';
import { isParkCommitSubject } from '../shared/parkCommit';
import { PROJECTS_FILE, type ProjectSuite, type RuleSkips } from './projects';
import { ruleHoldReason, ruleWorker, type CardRuleHold, type CheckRun } from './ruleCheck';
import { knownRedGuidance, DeclineCause, QueuedCampSuite, campRunsSuite } from './harnessFfMergeMail';
import { dirtyOverlap, treeStatus } from './dirtyOverlap';
import { INTEGRATION_BRANCH, RosterEntry, defaultGit, isRaw, resolveRepoKind, cleanBranch, isValidBranch, headNamedIn, workerBranchPrefixes, typedMergeBranch, skippedCardBranches, isAnotherWorkersBranch, typedCardBranches, resolveCommit, branchExists, branchIntegratedIn, recordedMergeOnTarget, recordedLandingOf, branchTip, acceptedElsewhere, cardMergeBranch, landableBranch, patchIdOf, canonicalPath, MIN_RECORDED_SHA_LENGTH, findWorktree, RepoKind } from './harnessFfMergeRepo';
import { removeWorktreeGuarded } from './worktreeGuard';
import { campToolCall, campToolEngine } from '../shared/campToolCall';
export { knownRedGuidance, campRunsSuite, declineMail } from './harnessFfMergeMail';
export type { DeclineCause, QueuedCampSuite } from './harnessFfMergeMail';
export { parseDirtyPaths } from './dirtyOverlap';
export { INTEGRATION_BRANCH, defaultGit, resolveRepoKind, typedMergeBranch, typedCardBranches, findWorktree } from './harnessFfMergeRepo';
export type { RosterEntry, SupportedRepoKind, RepoKind } from './harnessFfMergeRepo';

export { mentionsCardId } from './doneCard';
export * from './promptPricing';

export interface HarnessFfMergeDeps {
  localOnlyAgents?: string[] | (() => string[]);
  gtSuiteInertPaths?: () => unknown; gtGreenCarryMaxFiles?: () => unknown; gateBuiltFiles?: () => unknown; // the settings, read at each gate job (gtSuiteKey.ts, gtGreenCarry.ts, gateBuiltFiles.ts)
  /** The complete repo map (the hive fills it from projects.json, see mergeRepos): a kind left out has no repo. */
  repos?: {
    GT?: string;
    HoHo?: string;
    Camp?: string;
    [kind: string]: string | undefined;
  };
  /** Each kind's base branch from projects.json (mergeProjects); a legacy kind with none uses INTEGRATION_BRANCH. */
  bases?: Record<string, string>;
  /** Each kind's test and type check setting (mergeProjects): the gate runs it instead of reading the worker's line. */
  suites?: Record<string, ProjectSuite>;
  /** The names each repo's rule hold ignores, by repo path (projects.json ruleSkipNames). */
  ruleSkips?: Record<string, RuleSkips>;
  git?: (cwd: string, args: string[]) => { status: number; stdout: string; stderr: string };
  /** Card 2232: where a landed target is pushed and a failed push is asked about. Unset in unit tests that merge into a bare fixture. */
  land?: LandDeps;
  /** Runs check-wikilinks for the rule hold (tests inject one). */
  wikilinkRun?: CheckRun;
  /** Card stickyappr: clears a harness prompt-growth hold on the card once a done measures no growth. */
  liftNetHold?: (cardId: string) => void;
}

/** A done whose text claims a branch ("branch owner/name"): a handoff claim, so a card without the typed branch is refused. */
const BRANCH_CLAIM = /\bbranch\s*:?\s+[A-Za-z0-9._-]+\/[A-Za-z0-9._\/-]+/i;

export interface HiveMessageLike {
  act?: unknown;
  to?: unknown;
  subject?: unknown;
  body?: unknown;
  conversation?: unknown;
  partial?: unknown;
  needsBossDecision?: unknown;
}

/** `kind` tells the outcomes apart: switch on it, so a field read in the wrong case does not compile. */
export type HarnessFfMergeOutcome =
  | { kind: 'pending-suite'; ok: false; pendingSuite: QueuedCampSuite; repo: string; branch: string; target: string; cardId?: string; requeue?: string; fixForwardBranch?: string; visualCarried?: VisualCarry }
  | {
      /** The gates passed: merged when onTarget is set, a dry run otherwise. */
      kind: 'passed';
      ok: true;
      /** The visual gate passed on a PASS carried from an earlier head; Camp records it on the card. */
      visualCarried?: VisualCarry;
      repo: string;
      branch: string;
      head: string;
      target: string;
      testLine: string;
      cardId?: string;
      /** The worker's branch tip `head` was made from: `head` itself unless the gate rebased or resolved it in scratch. */
      source?: string;
      /** The target's tip just before this merge: the merge review range is before..head. */
      before?: string;
      /** Card 4161: set when the card's own merged branch was replaced by this new fix-forward branch; Camp records it as card.branch. */
      fixForwardBranch?: string;
      /** The worktree the branch was fetched from, when git lists one. */
      worktree?: string;
      /** Card 796: the target ref now holds head (this evaluation moved it); a dry run leaves it unset, its review lands it. */
      onTarget?: true;
      /** Card 2232: where the push of the landed target stands (absent when no land deps were given). */
      land?: LandOutcome;
    }
  | {
      /** A gate said no; `cause` picks what the worker is told. */
      kind: 'declined';
      ok: false;
      repo: string;
      branch: string;
      target: string;
      reason: string;
      gate: 1 | 2 | 3;
      cause: DeclineCause;
      cardId?: string;
      /** The worker commit a camp-suite or dirty decline judged, or the tip a failed gate rebase could not land. */
      head?: string;
      /** A dirty decline: the merge's files that have uncommitted edits in the main tree. */
      dirtyFiles?: readonly string[];
      /** The failing test names a camp-suite decline reported, typed (empty when the suite could not verify). */
      failing?: readonly string[];
      /** Card 601: the failing tests the target is red on too, so a fix card is filed for them and no others. */
      redOnTarget?: readonly string[];
    }
  | {
      /** The named branch is merged but the worker's worktree is ahead: the Boss must pick the branch. */
      kind: 'refused';
      ok: false;
      refused: true;
      repo: string;
      branch: string;
      target: string;
      reason: string;
      cardId?: string;
      /** The repo the project's projects.json entry names is not on disk: the worker's branch is not at fault. */
      configError?: true;
      /** With configError: the projects.json entry to fix. */
      project?: string;
      /** A replayed done whose branch moved after review: the reviewed head, the new head and the commit subjects added. */
      movedSinceReview?: { reviewed: string; head: string; added: readonly string[] };
      /** The cause is outside the card, the head and projects.json and can end by itself, so a gate run ahead of it is not wasted. */
      mayClear?: true;
    }
  | {
      /** Not merged and not a failure: nothing for the worker to redo, so no retry mail. */
      kind: 'skipped';
      ok: false;
      skipped: true;
      /** Set when a Lime/visual review must happen first; the Boss is mailed. */
      reviewGate?: true;
      /** With reviewGate: the hold is a missing Snivy visual PASS at the tip (card 650); the worker gets the capture instruction. */
      visualVerdictMissing?: true;
      /** Card 4946: the diff changes code a recorded rule names; the worker confirms or updates the rule. */
      ruleHold?: CardRuleHold;
      /** Set when a worker's done declared partial scope or requested a Boss decision. */
      partialHold?: true;
      decisionQuestion?: string;
      /** Set when the branch's work is already on the target, so nothing is left unmerged. */
      alreadyMerged?: true;
      /** The worker's branch tip, when `head` is that tip and not a recorded landing. */
      source?: string;
      /** With an approval hold: the measured rendered prompt delta of the held head, when positive. */
      promptDelta?: number;
      /** With an approval hold: the tokens the merge re-derived at the held head, when they differ from the card's (card 2200). */
      tokens?: TokensField;
      /** Set when a tests-first handoff's tip waits for the Boss's reviewPassed: the done is kept to replay then (card 2182). */
      awaitsReview?: true;
      /** The branch is another worker's and nothing made it the sender's: the sender is told how to move the commits. */
      notOwner?: true;
      /** The branch tip is already on the target but the card records no merge of it: the close names that, not a missing merge. */
      landedUnrecorded?: true;
      /** Card 491: the target is diverged from its upstream or cannot fast-forward; the Boss was mailed and the card is not blamed. */
      targetHeld?: true;
      /** With reviewGate: the fix-forward branch the held done names (card loaqco); Camp records it as card.branch. */
      fixForwardBranch?: string;
      /** With alreadyMerged from the integrated check: the tree and branch tip to close out. */
      worktree?: string;
      head?: string;
      repo: string;
      branch: string;
      target: string;
      reason: string;
      cardId?: string;
    };

/** How many of the dirty files a decline names. */
const DIRTY_FILES_NAMED = 10;

/** Result summaries that mean the run failed. */
const FAILURE_PATTERNS = [
  /\bPassed!\s*-\s*Failed:\s*([1-9]\d*)/gi,
  /\bFailed:?\s*([1-9]\d*)/gi,
  /\bfailed=([1-9]\d*)/gi,
  /^#\s*fail\s+([1-9]\d*)/gim,
  /\bnode\s+--test\s+(\d+)\/(?!\1\b)\d+/gi,
  // Python unittest
  /\bFAILED\s*\((?:failures|errors)=\d+/g,
  /\b([1-9]\d*)\s+(?:test|check)s?\s+fail(?:ed)?\b/gi,
  /\b([1-9]\d*)\s+FAIL\s+lines?\b/gi,
  /\b([1-9]\d*)\s+errors?\s+CS\b/gi,
  /\b([1-9]\d*)\s+CS\s+errors?\b/gi,
  // NUnit results.xml <test-run ... failed="2" ...>
  /<test-run\b[^>]*\bfailed="[1-9]\d*"[^>]*>/gi
];

/** Result summaries that mean the run passed. */
const PASSING_PATTERNS = [
  // dotnet test
  /\bPassed!?\s*-?\s*Failed:?\s*0\b/gi,
  /\bFailed:\s*0,\s*Passed:\s*\d+/gi,
  /\bPassed\s+(\d+)\/\1\b/gi,
  // node --test
  /^#\s*fail\s+0\b/gim,
  /\bnode\s+--test\s+(\d+)\/\1\b/gi,
  // Python unittest; "Ran 0 tests" is no evidence
  /\bRan\s+[1-9]\d*\s+tests?\s+in\s+[\d.]+s\s*OK\b/gi,
  // Unity compile / Tundra
  /\bTundra build success\b/gi,
  /\b0\s+error\s+CS\b/gi,
  /\b0\s+CS\s+errors?\b/gi,
  // Game broker / runner test outputs
  /\bALL\s+PASS\b/g,
  /\b(?:total|passed)=\d+.*?\bfailed=0\b/gi,
  /\b\d+\/\d+\s+checks\s+PASS\b/gi,
  /\b\d+\/\d+\s+pass(?:ed)?\b/gi,
  /\b\d+\s+pass(?:ed)?,\s*0\s+fail(?:ed)?\b/gi,
  // NUnit results.xml <test-run ... result="Passed" ... failed="0" ...>
  /<test-run\b(?=[^>]*\bresult="Passed")(?=[^>]*\bfailed="0")[^>]*>/gi
];

const LABELLED_RESULT = /(?:verbatim(?:\s+output|\s+final\s+line)?|test(?:s|\s+suite)?):\s*[`'"]?([^\n`'"]+)/i;

/**
 * Extracts a verbatim test result line from message text, or reports why it failed.
 *
 * The LAST result summary in the text decides. A report that shows an intentional
 * red-first run and then a green final run passes; a green run followed by a red one,
 * or red evidence with no later green result, is refused. Only recognised summary
 * formats count, so arbitrary failure wording after a pass cannot be waved through
 * and a later pass cannot be fabricated from prose.
 */
export function extractVerbatimTestLine(text: string): { ok: boolean; line?: string; reason?: string } {
  const events: Array<{ at: number; end: number; pass: boolean }> = [];
  for (const [patterns, pass] of [[FAILURE_PATTERNS, false], [PASSING_PATTERNS, true]] as const) {
    for (const pat of patterns) {
      for (const m of text.matchAll(pat)) {
        const at = m.index ?? 0;
        const end = at + m[0].length;
        if (pass && /\b0\s+pass(?:ed)?\b/i.test(m[0]) && !/\bfailed:?\s*0\b/i.test(m[0])) continue;
        events.push({ at, end, pass });
      }
    }
  }

  if (events.length) {
    // The latest summary wins; at the same position a failure beats a pass.
    events.sort((a, b) => a.at - b.at || Number(b.pass) - Number(a.pass));
    let last = events[events.length - 1];
    if (last.pass) {
      // Report the first line of the final all-green stretch, after any red-first run.
      let k = events.length - 1;
      while (k > 0 && events[k - 1].pass) k--;
      last = events[k];
    }
    const lineStart = text.lastIndexOf('\n', last.at) + 1;
    const nl = text.indexOf('\n', last.end);
    const line = text.slice(lineStart, nl < 0 ? undefined : nl).trim();
    return last.pass ? { ok: true, line } : { ok: false, reason: `tests failed: ${line}` };
  }

  const labelled = LABELLED_RESULT.exec(text);
  if (labelled) return { ok: true, line: labelled[1] };

  return { ok: false, reason: 'done message is missing a verbatim test result line' };
}

/** The branch a `kind` handoff merges into: its projects.json base, else the legacy integration branch; '' for a derived
 *  kind with no base (a config problem, never a guessed branch). */
export function targetBranch(kind: RepoKind, bases?: Record<string, string> | null): string {
  const own = (o: Record<string, string> | null | undefined): string => (o && Object.prototype.hasOwnProperty.call(o, kind) && typeof o[kind] === 'string' ? o[kind] : '');
  return own(bases) || own(INTEGRATION_BRANCH as Record<string, string>);
}

/** The worktree that has `branch` checked out, or null; `main` is true for the repo's own tree. */
function checkoutOf(repo: string, branch: string, gitCmd = defaultGit): { path: string; main: boolean } | null {
  const res = gitCmd(repo, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0) return null;
  const blocks = res.stdout.split(/\n\n+/);
  for (let i = 0; i < blocks.length; i++) {
    const at = /^worktree (.+)$/m.exec(blocks[i]);
    const on = /^branch refs\/heads\/(.+)$/m.exec(blocks[i]);
    if (at && on && on[1] === branch) return { path: at[1], main: i === 0 };
  }
  return null;
}

/** Where a held branch is worked, for the Boss's mail: a tree the done names that has it checked out, else the linked
 *  worktree that does. Never the repo's own tree. */
export function workerTreeOf(repo: string, branch: string, doneText: string, gitCmd = defaultGit): string | undefined {
  for (const [, named] of doneText.matchAll(/(?:^|[\s`'"(=:\[])(\/[^\s`'"()<>\[\]|,;*]+)/g)) {
    const dir = named.replace(/[.:]+$/, '');
    if (!existsSync(join(dir, '.git')) || canonicalPath(dir) === canonicalPath(repo)) continue;
    if (gitCmd(dir, ['symbolic-ref', '--quiet', 'HEAD']).stdout.trim() === `refs/heads/${branch}`) return dir;
  }
  const checkout = checkoutOf(repo, branch, gitCmd);
  return checkout && !checkout.main ? checkout.path : undefined;
}

/** Why `target` cannot take a merge in `repo`, or null when it is a local branch there. */
function missingTarget(repo: string, target: string, gitCmd = defaultGit): string | null {
  return resolveCommit(repo, `refs/heads/${target}`, gitCmd) ? null : `target branch ${target} does not exist in ${repo}`;
}

/** The paths a stopped rebase in `dir` left unmerged: a real conflict, as opposed to a rebase that never ran. */
function conflictedPaths(dir: string, gitCmd: typeof defaultGit): string[] {
  try {
    const res = gitCmd(dir, ['diff', '--name-only', '--diff-filter=U', '-z']);
    return res.status === 0 ? res.stdout.split('\0').filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** Rebases a branch that no worktree has checked out (its worker moved to another card) in a scratch worktree, then
 *  moves the ref only if it still names `candidate`. The worker's own checkout is never read or written. */
function rebaseInScratch(plan: QueuedCampSuite, base: string, candidate: string, moveRef: boolean, gitCmd = defaultGit): CampSuitePlan | CampSuiteEvidence {
  const { repo, target, branch } = plan;
  const fail = (rebaseFailure: string): CampSuiteEvidence => ({ ...plan, rebaseFailure });
  const scratch = campTempDir('rebase');
  const tree = join(scratch, 'tree');
  try {
    const add = gitCmd(repo, ['worktree', 'add', '--quiet', '--detach', tree, candidate]);
    if (add.status !== 0) return fail(`Could not rebase ${branch} onto ${target}: ${(add.stderr || add.stdout).trim()}`);
    const rebase = gitCmd(tree, [...GATE_REBASE_ARGS, base]);
    if (rebase.status !== 0) {
      const files = conflictedPaths(tree, gitCmd);
      gitCmd(tree, [...GATE_REBASE, '--abort']);
      const failure = fail(`Could not rebase ${branch} onto ${target}: ${(rebase.stderr || rebase.stdout).trim()}.`);
      return files.length ? { ...failure, conflict: { files } } : failure;
    }
    const rebased = resolveCommit(tree, 'HEAD', gitCmd);
    if (!rebased || gitCmd(repo, ['merge-base', '--is-ancestor', base, rebased]).status !== 0) return fail(`Could not verify the rebased ${branch} against ${target}.`);
    if (!moveRef) return { repo, base, candidate: rebased, rebasedFrom: candidate };
    const moved = gitCmd(repo, ['update-ref', `refs/heads/${branch}`, rebased, candidate]);
    if (moved.status !== 0) return fail(`Could not move ${branch} to its rebased tip: ${(moved.stderr || moved.stdout).trim()}`);
    return { repo, base, candidate: rebased };
  } finally {
    removeWorktreeGuarded(tree, { reason: 'rebase scratch tree', force: 1 }, (a) => gitCmd(repo, a));
    removeTreeSync(scratch);
  }
}

/** Refresh the base at the head of the suite queue. Only rebase the pinned, clean
 * worker branch in its registered linked worktree. */
export function prepareQueuedCampSuite(plan: QueuedCampSuite, gitCmd = defaultGit, workerIdle?: () => boolean, upstream: UpstreamGateDeps = { lastRow: () => undefined }, upstreamOpts: { fetch?: boolean } = {}): CampSuitePlan | CampSuiteEvidence {
  const { repo, target, branch, worktree } = plan;
  // Card 491: the target is fetched and fast-forwarded first, so a card cut from upstream never blames itself; a diverged or held target is refused by name.
  const gate = gateTargetUpstream(repo, target, upstream, upstreamOpts);
  if (!gate.proceed) return { ...plan, rebaseFailure: gate.reason ?? `Target ${target} is held.`, ...(gate.held ? { targetHeld: gate.held } : {}) };
  const base = resolveCommit(repo, `refs/heads/${target}`, gitCmd);
  if (!base) return { ...plan, rebaseFailure: `Could not resolve ${target} before the Camp suite.` };

  const branchRef = `refs/heads/${branch}`;
  const currentCandidate = resolveCommit(worktree === '.' ? repo : worktree, branchRef, gitCmd);
  if (!currentCandidate) {
    return { ...plan, rebaseFailure: `Could not resolve ${branch} before the Camp suite.` };
  }
  const ff = gitCmd(repo, ['merge-base', '--is-ancestor', base, currentCandidate]);
  if (ff.status === 0) return { repo, base, candidate: currentCandidate };
  if (ff.status !== 1 || gitCmd(repo, ['merge-base', base, currentCandidate]).status !== 0) {
    return { ...plan, rebaseFailure: `Could not find a common base for ${branch} and ${target}.` };
  }

  if (!checkoutOf(repo, branch, gitCmd)) {
    const moved = rebaseInScratch(plan, base, currentCandidate, true, gitCmd);
    return 'rebaseFailure' in moved ? moved : { repo, base, candidate: moved.candidate, movedFrom: currentCandidate };
  }

  // A busy owner's checked-out ref stays put: the rebase runs in scratch and only the merge uses its tip.
  if (workerIdle && !workerIdle()) return rebaseInScratch(plan, base, currentCandidate, false, gitCmd);
  const checkout = checkoutOf(repo, branch, gitCmd);
  if (!checkout || checkout.main || worktree === '.' || canonicalPath(checkout.path) !== canonicalPath(worktree)
    || gitCmd(worktree, ['symbolic-ref', '-q', 'HEAD']).stdout.trim() !== branchRef) {
    return { ...plan, rebaseFailure: `Automatic rebase requires ${branch} to be checked out in its linked worker worktree.` };
  }
  const status = gitCmd(worktree, ['status', '--porcelain']);
  if (status.status !== 0 || status.stdout.trim()) {
    return { ...plan, rebaseFailure: `Cannot rebase ${branch}: its worker worktree could not be verified clean.` };
  }
  for (const operation of ['rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    const state = gitCmd(worktree, ['rev-parse', '--path-format=absolute', '--git-path', operation]);
    if (state.status !== 0 || existsSync(state.stdout.trim())) {
      return { ...plan, rebaseFailure: `Cannot rebase ${branch}: its worker worktree may have a Git operation in progress.` };
    }
  }

  const rebase = gitCmd(worktree, [...GATE_REBASE_ARGS, base]);
  if (rebase.status !== 0) {
    const files = conflictedPaths(worktree, gitCmd);
    const abort = gitCmd(worktree, [...GATE_REBASE, '--abort']);
    const detail = (rebase.stderr || rebase.stdout).trim();
    const recovery = resolveCommit(worktree, 'HEAD', gitCmd) === currentCandidate && gitCmd(worktree, ['status', '--porcelain']).stdout.trim() === ''
      ? '' : ` Check the worker worktree before retrying${abort.status === 0 ? '.' : `: ${abort.stderr.trim()}`}`;
    return { ...plan, rebaseFailure: `Could not rebase ${branch} onto ${target}: ${detail}.${recovery}`, ...(files.length ? { conflict: { files } } : {}) };
  }
  const rebased = resolveCommit(worktree, branchRef, gitCmd);
  if (!rebased || gitCmd(repo, ['merge-base', '--is-ancestor', base, rebased]).status !== 0) {
    return { ...plan, rebaseFailure: `Could not verify the rebased ${branch} against ${target}.` };
  }
  return { repo, base, candidate: rebased, movedFrom: currentCandidate };
}

/** The worktree's HEAD sha when it holds commits `target` lacks, else null. */
function worktreeAheadOf(repo: string, worktree: string, target: string, gitCmd = defaultGit): string | null {
  if (!worktree || worktree === '.') return null;
  const head = resolveCommit(worktree, 'HEAD', gitCmd);
  if (!head) return null;
  if (runThroughWorktreeRace(() => gitCmd(repo, ['fetch', worktree, head])).status !== 0) return null;
  return gitCmd(repo, ['merge-base', '--is-ancestor', head, target]).status === 0 ? null : head;
}

/** The landed commit of `tip`, when the card's merge record names it as its source and the worktree holds nothing past it. */
export function recordedTipLanding(card: Record<string, unknown> | null, repo: string, worktree: string, target: string, tip: string, gitCmd = defaultGit): string | null {
  const recorded = recordedLandingOf(card, repo, target, tip, gitCmd);
  return recorded && (worktreeAheadOf(repo, worktree, target, gitCmd) ?? tip) === tip ? recorded : null;
}

/** Process claims (test/process-claims.test.cjs). Prompts and docs interpolate them. */
export const PARTIAL_HOLD_CLAIM = 'a done message you write yourself holds the merge with `"partial":true` or `"needsBossDecision":{"q":"..."}` (finish_card takes neither)';
export const MERGE_FALSE_CLAIM = '`merge: false` on the done patch skips auto-merge';

/** Checks the 3 gates for auto-merging:
 *  1. branch ff-merges onto current main (git fetch first)
 *  2. touches none of Lime's uncommitted/dirty files in the main tree
 *  3. Camp's own suite permits the merge, or the Unity repo's done carries a test summary
 *  When all pass, performs `git merge --ff-only` of the fetched tip into current target (never pushed).
 */
export function evaluateAndExecuteFfMerge(opts: {
  repo: string;
  kind: RepoKind;
  /** The base branch to merge into; unset uses targetBranch(kind). */
  target?: string;
  branch: string;
  text: string;
  cardId?: string;
  worktree?: string;
  /** The Boss is closing the card, so work it already merged by hand is skipped too. */
  closing?: boolean;
  /** The card's record: its merges tell that a tip landed as another commit. */
  card?: Record<string, unknown> | null;
  campSuite?: CampSuiteEvidence;
  /** The project's own suite (HarnessFfMergeDeps.suites): gated like Camp's. */
  suite?: ProjectSuite;
  dryRun?: boolean;
  /** The head the merge review approved: a merge of any other head is refused. */
  expectedHead?: string;
  gitCmd?: (cwd: string, args: string[]) => { status: number; stdout: string; stderr: string };
  /** Pushes the landed target; unset means the merge stays local. */
  land?: LandDeps;
}): HarnessFfMergeOutcome {
  const gitCmd = opts.gitCmd || defaultGit;
  const repo = opts.repo;
  const branch = opts.branch;
  const target = opts.target || targetBranch(opts.kind);
  const absent = missingTarget(repo, target, gitCmd);
  if (absent) return { kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason: absent, cardId: opts.cardId };
  const refuse = (reason: string): HarnessFfMergeOutcome => ({ kind: 'refused', ok: false, refused: true, repo, branch, target, reason, cardId: opts.cardId });
  const closed = claudeMergeRefusal(repo);
  if (closed) return refuse(closed);
  // A report naming the target's own tip never makes the target the source. A worker's done that names a head already on
  // the target is a late report (skipped); a close never skips on it, so the close is refused.
  if (branch === target) {
    const named = headNamedIn(repo, opts.text, gitCmd);
    if (!opts.closing && named && gitCmd(repo, ['merge-base', '--is-ancestor', named, target]).status === 0) {
      return { kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason: `${named.slice(0, 8)} named in the report is already on ${target}`, cardId: opts.cardId, alreadyMerged: true };
    }
    return refuse(`${branch} is the target branch of ${repo}, so there is nothing to merge it into: name the worker branch`);
  }
  const checkout = checkoutOf(repo, target, gitCmd);
  if (checkout && !checkout.main) {
    return { ...refuse(`${target} is checked out in worktree ${checkout.path}, so moving its ref would leave that tree stale: merge by hand`), mayClear: true } as HarnessFfMergeOutcome;
  }
  const worktree = opts.worktree || findWorktree(repo, branch, opts.text, gitCmd);

  // Gate 1: Fetch first. The tip is pinned to its sha, so no other fetch in this repo can empty or repoint it.
  const fetched = fetchTip(gitCmd, repo, worktree, branch);
  if (fetched.status !== 0) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 1,
      cause: 'fetch',
      reason: `git fetch failed: ${(fetched.stderr || fetched.stdout).trim()}`,
      cardId: opts.cardId
    };
  }
  let tip = fetched.sha;
  // The review approved `expectedHead`: that commit, or a rebase of it that carries the same patches.
  const reviewed = (head: string): boolean => {
    if (!opts.expectedHead) return false;
    if (head === opts.expectedHead) return true;
    const key = patchKeyOf(repo, opts.expectedHead, target, gitCmd);
    return !!key && key === patchKeyOf(repo, head, target, gitCmd);
  };
  // A re-sent or late report for work already on the target: nothing to merge or redo.
  if (gitCmd(repo, ['merge-base', '--is-ancestor', tip, target]).status === 0) {
    const integrated = `${branch} is already integrated into ${target}`;
    const ahead = worktreeAheadOf(repo, worktree, target, gitCmd);
    // The review approved exactly the worktree's head and it builds on the branch tip (a detached or lagging
    // branch ref): that head is the work to merge, so the stale ref does not make it "integrated".
    const reviewedAhead = Boolean(ahead && reviewed(ahead));
    if (ahead && !reviewedAhead) {
      return {
        kind: 'refused',
        ok: false,
        refused: true,
        repo,
        branch,
        target,
        reason: `${integrated}, but worktree ${worktree} HEAD ${ahead.slice(0, 8)} is ahead of ${target}: the new work is on another branch, so nothing was merged`,
        cardId: opts.cardId
      };
    }
    if (!reviewedAhead) {
      const head = tip;
      return { kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason: integrated, cardId: opts.cardId, alreadyMerged: true, worktree, head, source: head };
    }
    // The reviewed worktree head (fetched by worktreeAheadOf) is the work to merge from here on.
    tip = ahead as string;
  }
  // The card's merge record names this tip as its source: it landed. Work past the tip (a newer reviewed head, a detached worktree head) still merges.
  const recorded = !opts.expectedHead || opts.expectedHead === tip ? recordedTipLanding(opts.card ?? null, repo, worktree, target, tip, gitCmd) : null;
  if (recorded) {
    return { kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason: `${branch} at ${tip.slice(0, 9)} is already on ${target} as ${recorded.slice(0, 9)}`, cardId: opts.cardId, alreadyMerged: true, head: recorded };
  }
  if (opts.closing && tipPatchesOnTarget(repo, target, tip, gitCmd)) {
    return { kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason: `every commit of ${branch} is already on ${target} by patch-id`, cardId: opts.cardId, alreadyMerged: true };
  }

  // Lime's rule: no AI co-author trailer in any repo. The worker amends its commit; the harness does not rewrite it.
  const listed = listAiTrailerCommits(repo, cardRevs(repo, target, tip, gitCmd) ?? `${target}..${tip}`, gitCmd);
  if ('error' in listed) {
    const diverged = gitCmd(repo, ['merge-base', '--is-ancestor', target, tip]).status === 0 ? '' : `; ${branch} also does not fast-forward onto ${target}`;
    return { ...refuse(`could not list ${branch} commits to check for AI co-author trailers (${listed.error})${diverged}: re-send after fixing git log in ${repo}`), mayClear: true } as HarnessFfMergeOutcome;
  }
  const aiHits = listed.hits;
  if (aiHits.length) {
    const named = aiHits.map((h) => `${h.sha.slice(0, 8)} (${h.trailers.join(' | ')})`).join('; ');
    return refuse(`${branch} has commit(s) with an AI co-author trailer, which Lime's rule forbids: ${named}. Amend the message to drop it and re-send`);
  }

  // Camp runs the suite itself for Camp, GT (card 3987) and a project with a `suite`; the rest send their test result line.
  const suiteGated = campRunsSuite(opts.kind) || !!opts.suite;
  const testCheck = suiteGated ? undefined : extractVerbatimTestLine(opts.text);
  if (testCheck && !testCheck.ok) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 3,
      cause: 'tests',
      reason: testCheck.reason?.startsWith('tests failed') ? knownRedGuidance(testCheck.reason, [testCheck.reason]) : testCheck.reason || 'done message is missing a verbatim test result line',
      cardId: opts.cardId
    };
  }

  const base = suiteGated ? resolveCommit(repo, `refs/heads/${target}`, gitCmd) : null;
  const fetchedTip = suiteGated ? tip : null;
  const evidence = suiteGated ? opts.campSuite : undefined;
  const suiteKind = opts.kind === 'GT' ? { kind: 'GT' as const } : {};
  // Evidence from a scratch rebase of the fetched tip stands for that tip; any other tip means the worker moved on.
  const scratchTip = evidence && !('rebaseFailure' in evidence) && evidence.rebasedFrom && evidence.rebasedFrom === fetchedTip
    ? resolveCommit(repo, evidence.candidate, gitCmd) : null;
  const candidate = scratchTip ?? fetchedTip;
  if (evidence && 'rebaseFailure' in evidence) {
    // Card 491: a held target is the target's exception (the Boss is mailed), so the card is neither declined nor blamed.
    if (evidence.targetHeld) return { kind: 'skipped', ok: false, skipped: true, targetHeld: true, repo, branch, target, reason: evidence.rebaseFailure, cardId: opts.cardId };
    return { kind: 'declined', ok: false, repo, branch, target, gate: 1, cause: 'diverged', reason: evidence.rebaseFailure, cardId: opts.cardId, ...(fetchedTip ? { head: fetchedTip } : {}) };
  }
  const staleEvidence = Boolean(
    suiteGated
    && evidence
    && !('rebaseFailure' in evidence)
    && !opts.expectedHead
    && evidence.repo === repo
    && (evidence.base !== base || evidence.candidate !== candidate)
    && (evidence.result.ok || evidence.candidate !== candidate)
  );
  if (staleEvidence && base && candidate) {
    // Card 826: the re-queue names why the evidence went stale, so routing can log it.
    const requeue = evidence?.base !== base
      ? `target moved from ${String(evidence?.base).slice(0, 8)} to ${base.slice(0, 8)} during the suite`
      : `branch moved from ${String(evidence?.candidate).slice(0, 8)} to ${candidate.slice(0, 8)} during the suite`;
    return { kind: 'pending-suite', ok: false, repo, branch, target, pendingSuite: { repo, base, candidate, target, branch, worktree, ...suiteKind }, cardId: opts.cardId, requeue };
  }
  // Gate 1: Check fast-forward. Camp tests and merges the same commit pair.
  const ffRes = gitCmd(repo, ['merge-base', '--is-ancestor', base ?? target, candidate ?? tip]);
  if (ffRes.status !== 0 && (!suiteGated || !!opts.campSuite)) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 1,
      cause: 'diverged',
      reason: `branch does not fast-forward onto ${target} (target has diverged or moved)`,
      cardId: opts.cardId
    };
  }

  // Gate 2: Check dirty paths in target tree
  const statusRes = treeStatus(repo, gitCmd);
  if (statusRes.status !== 0) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 2,
      cause: 'status',
      reason: `git status failed in ${repo} (core.bare=${gitCmd(repo, ['config', 'core.bare']).stdout.trim() || 'unset'}, GIT_DIR=${process.env.GIT_DIR || 'unset'}, GIT_WORK_TREE=${process.env.GIT_WORK_TREE || 'unset'}): ${(statusRes.stderr || statusRes.stdout).trim()}`,
      cardId: opts.cardId
    };
  }

  const dirtyFiles = dirtyOverlap(repo, base ?? target, candidate ?? tip, gitCmd, statusRes)?.slice(0, DIRTY_FILES_NAMED) ?? [];
  if (dirtyFiles.length > 0) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 2,
      cause: 'dirty',
      reason: `incoming commits touch dirty files in main tree: ${dirtyFiles.join(', ')}`,
      cardId: opts.cardId,
      head: candidate ?? tip,
      dirtyFiles
    };
  }

  let testLine = testCheck?.line || '';
  if (suiteGated) {
    const declined = (reason: string, failing: readonly string[] = [], redOnTarget: readonly string[] = []): HarnessFfMergeOutcome => ({
      kind: 'declined', ok: false, repo, branch, target, gate: 3, cause: 'camp-suite', reason, cardId: opts.cardId, head: candidate ?? undefined, failing, ...(redOnTarget.length ? { redOnTarget } : {})
    });
    if (!base || !candidate) return declined('Could not resolve the commits for the full Camp suite.');
    if (!evidence) return { kind: 'pending-suite', ok: false, repo, branch, target, pendingSuite: { repo, base, candidate, target, branch, worktree, ...suiteKind }, cardId: opts.cardId };
    if (evidence.repo !== repo || evidence.base !== base || evidence.candidate !== candidate) {
      return declined('The target or worker commit moved during the full Camp suite. Send a fresh done for the current commits.');
    }
    if (!evidence.result.ok) return declined(knownRedGuidance(evidence.result.reason, evidence.result.failing ?? [], evidence.result.redOnTarget ?? []), evidence.result.failing, evidence.result.redOnTarget);
    if (checkout && (gitCmd(repo, ['symbolic-ref', '-q', 'HEAD']).stdout.trim() !== `refs/heads/${target}` || resolveCommit(repo, 'HEAD', gitCmd) !== base)) {
      return declined('The target checkout changed during verification. Send a fresh done for the current commits.');
    }
    testLine = evidence.result.line;
  }

  // All 3 gates passed: perform fast-forward merge into target (never push!)
  // Lime's main tree keeps whatever it has checked out: only a target it is on moves through a merge.
  const before = base ?? (resolveCommit(repo, `refs/heads/${target}`, gitCmd) as string);
  const incoming = candidate ?? tip;
  if (opts.expectedHead && !reviewed(resolveCommit(repo, incoming, gitCmd) ?? incoming)) {
    return refuse(`${branch} moved after the merge review (reviewed ${opts.expectedHead.slice(0, 8)}): not merged`);
  }
  if (opts.dryRun) {
    const head = resolveCommit(repo, incoming, gitCmd) ?? incoming;
    return { kind: 'passed', ok: true, repo, branch, target, head, source: tip, testLine, cardId: opts.cardId, worktree: opts.worktree };
  }
  const oldTip = resolveCommit(repo, `refs/heads/${target}`, gitCmd) ?? undefined;
  // Card 784: the merge tool moves the same checkout; one writer at a time. A lock held past its wait reads as a failed merge.
  const lockedMerge = withRepoMergeLock(repo, `gate: ${branch} -> ${target}`, () => checkout
    ? gitCmd(repo, ['merge', '--ff-only', incoming])
    : gitCmd(repo, ['update-ref', `refs/heads/${target}`, incoming, before]));
  const mergeRes = lockedMerge.ok ? lockedMerge.value : { status: 1, stdout: '', stderr: lockedMerge.error };
  if (mergeRes.status !== 0) {
    return {
      kind: 'declined',
      ok: false,
      repo,
      branch,
      target,
      gate: 1,
      cause: 'merge',
      reason: `Fast-forward merge failed: ${(mergeRes.stderr || mergeRes.stdout).trim()}`,
      cardId: opts.cardId
    };
  }

  const head = resolveCommit(repo, `refs/heads/${target}`, gitCmd) as string;
  // Card 2232: Camp pushes the landed target (never forced); a failed push keeps the merge and files an ASK ME.
  const land = opts.land ? landAndPush({ route: opts.closing ? 'close' : 'auto-merge', repo, target, head, cardId: opts.cardId, fetch: true }, opts.land) : undefined;

  return {
    kind: 'passed',
    ok: true,
    repo,
    branch,
    head,
    source: tip,
    target,
    testLine,
    cardId: opts.cardId,
    onTarget: true,
    ...(land ? { land } : {}),
    ...(oldTip ? { before: oldTip } : {}),
    ...(worktree !== '.' ? { worktree } : {})
  };
}

const workerKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The other roster worker whose name prefixes `branch` (`pikachu/...`), or null. */
function branchOwner(branch: string, sender: string, roster?: readonly RosterEntry[]): string | null {
  const slash = branch.indexOf('/');
  if (slash <= 0 || !roster) return null;
  const prefix = workerKey(branch.slice(0, slash));
  const keys = (a: RosterEntry): string[] => [a.name ? workerKey(a.name) : '', workerKey(a.id), workerKey(a.id.replace(/-[a-z0-9]+$/i, ''))].filter(Boolean);
  const self = roster.find((a) => a.id === sender);
  if (self ? keys(self).includes(prefix) : workerKey(sender.replace(/-[a-z0-9]+$/i, '')) === prefix) return null;
  const other = roster.find((a) => a.id !== sender && keys(a).includes(prefix));
  return other ? other.id : null;
}

/** The card's holder finished on a former worker's branch of it, so the branch is now theirs: no commits to move.
 *  The done must cite the branch's tip (finish_card's does) or the head a gate move made that tip from, so a pick the harness made alone never merges stale work. */
function takesOver(card: Record<string, unknown>, cardId: string | undefined, branch: string, sender: string, text: string, repo: string, gitCmd: typeof defaultGit): boolean {
  if (!cardId || cardOwner(card as never) !== sender) return false;
  const prior = Array.isArray(card.priorBranches) ? card.priorBranches : [];
  if (!prior.includes(branch) && !branch.split('/').includes(cardId)) return false;
  const tip = resolveCommit(repo, `refs/heads/${branch}`, gitCmd);
  // The suite gate rebases the branch after the done was sent: the card's gate moves lead the new tip back to the cited one.
  const cited = tip ? gateOriginsOf(card, tip) : [];
  return [...text.matchAll(/\b[0-9a-f]{7,40}\b/gi)].some((m) => cited.includes(resolveCommit(repo, m[0], gitCmd)?.toLowerCase() ?? ''));
}

/** Why a done must not auto-merge before a review, or null. */
export function reviewGateReason(card: Record<string, unknown>, text: string, config?: { localOnlyAgents?: unknown }, sender?: string, at?: LookAt): string | null {
  const localOnlyAgents = typeof config?.localOnlyAgents === 'function' ? config.localOnlyAgents() : config?.localOnlyAgents;
  if (Array.isArray(localOnlyAgents) && ((typeof card.assignee === 'string' && localOnlyAgents.includes(card.assignee)) || (sender && localOnlyAgents.includes(sender)))) return APPROVAL_PENDING;
  if (needsLimeApproval(card, at)) return APPROVAL_PENDING;
  if (declaresNetHigher(card)) return APPROVAL_PENDING;
  if (card.project === 'PokeCamp' && card.merge !== false) {
    const missing = tokensError(card.tokens);
    if (missing) return `a PokeCamp done needs the typed tokens field on the card (task-patch tokens before the done): ${missing}`;
  }
  if (isArtWorkKind(card.kind) && !(at && reviewPassedAtRef(card, at))) return `the card is an art kind (${card.kind}) and needs review before merge`;
  if (PENDING_GATE_RE.test(text) || hasPendingGate(card)) return 'the done report or a worker note declares a pending review gate';
  return null;
}

/** The derived Token cost of the PokeCamp card a done resolves to, from its typed branch's diff; undefined when there is no card,
 *  no branch to measure, or the diff changes wake, mail or nudge code. */
export function deriveDoneTokens(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps: HarnessFfMergeDeps | undefined,
  roster: readonly RosterEntry[] | undefined,
  wakeCardIds: readonly string[] = []
): TokensField | undefined {
  const t = doneMeasureTarget(sender, msg, tasks, deps, roster, wakeCardIds);
  return t ? deriveDiffTokens(t.repo, t.target, t.branch, t.gitCmd) : undefined;
}

/** What deriveDoneTokens measures for a done: the repo, target, typed branch and git runner; undefined when nothing is measurable. */
function doneMeasureTarget(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps: HarnessFfMergeDeps | undefined,
  roster: readonly RosterEntry[] | undefined,
  wakeCardIds: readonly string[]
): { repo: string; target: string; branch: string; gitCmd: typeof defaultGit } | undefined {
  const card = resolveDoneCard(sender, msg, tasks, wakeCardIds).card;
  if (!card || card.project !== 'PokeCamp' || card.merge === false) return undefined;
  const repo = deps?.repos?.Camp || '';
  if (!repo || !existsSync(repo)) return undefined;
  const gitCmd = deps?.git || defaultGit;
  const target = targetBranch('Camp', deps?.bases);
  const branch = cardMergeBranch(repo, card, msg, sender, roster, target, gitCmd);
  return branch ? { repo, target, branch, gitCmd } : undefined;
}

/** Starts the non-blocking prompt renders deriveDoneTokens will need (the branch's merge base and tip). Returns the promise
 *  to wait for, or undefined when every render is already cached (or there is nothing to measure), so the sync derive
 *  never renders on the main thread. */
export function warmDoneRenders(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps: HarnessFfMergeDeps | undefined,
  roster: readonly RosterEntry[] | undefined,
  wakeCardIds: readonly string[] = []
): Promise<void> | undefined {
  const t = doneMeasureTarget(sender, msg, tasks, deps, roster, wakeCardIds);
  if (!t) return undefined;
  const base = cardBase(t.repo, t.target, `refs/heads/${t.branch}`, t.gitCmd);
  const tip = t.gitCmd(t.repo, ['rev-parse', '--verify', `refs/heads/${t.branch}^{commit}`]);
  if (!base || tip.status !== 0) return undefined;
  if (diffChangesWakeCode(t.repo, base, `refs/heads/${t.branch}`, t.gitCmd)) return undefined;
  const shas = [base, tip.stdout.trim()].filter((x) => x && peekRenderedPromptChars(x) === 'unknown');
  if (!shas.length) return undefined;
  return Promise.all(shas.map((x) => prewarmRenderedPrompt(t.repo, x, t.gitCmd))).then(() => undefined);
}

/** A PokeCamp done or card whose own Tokens verdict is "net: higher". */
export function declaresNetHigher(card: Record<string, unknown>): boolean {
  if (card.project !== 'PokeCamp' || netHigherApproved(card)) return false;
  return netHigherVerdict(card.tokens) && !tokensHasApproval(card.tokens);
}

export const APPROVAL_PENDING = 'approval pending';

/** An approval hold the harness set for net higher (card stickyappr): it follows the measured delta, unlike a Boss-set approvalRequired. */
export function isDerivedNetHold(card: Record<string, unknown>): boolean {
  return card.netHigherHeld === true && card.approvalRequired === true;
}

/** A harness net-higher hold whose branch no longer grows prompt text and whose Token cost no longer says higher. */
export function staleDerivedHold(card: Record<string, unknown>, delta: number): boolean {
  return isDerivedNetHold(card) && delta <= 0 && !declaresNetHigher(card) && !tokensHasApproval(card.tokens);
}

/** The card as the gates see it once a stale harness hold is lifted. */
export function withoutDerivedHold(card: Record<string, unknown>): Record<string, unknown> {
  const { netHigherHeld: _held, ...rest } = card;
  return { ...rest, approvalRequired: false };
}

/** A harness prompt-growth hold re-derived from the branch's current delta (card stickyappr); a Boss-set hold is kept. */
export function liftStaleHold<C extends Record<string, unknown> | undefined>(card: C, repo: string, targetRef: string, branch: string): C {
  if (!card || !repo || !targetRef || !branch || card.project !== 'PokeCamp' || !isDerivedNetHold(card) || tokensHasApproval(card.tokens as TokensField)) return card;
  const delta = promptTextDelta(repo, targetRef, branch.replace(/^refs\/heads\//, ''));
  return delta !== undefined && staleDerivedHold(card, delta) ? withoutDerivedHold(card) as C : card;
}

/**
 * True when a recorded merge sha names the tip. The Boss writes short (9-char) shas into card.merges, so the
 * recorded sha may be a prefix of the full tip, but only one of at least MIN_RECORDED_SHA_LENGTH hex characters.
 */
function recordedShaNamesTip(recorded: string, tip: string): boolean {
  const sha = recorded.toLowerCase();
  return new RegExp(`^[0-9a-f]{${MIN_RECORDED_SHA_LENGTH},}$`).test(sha) && tip.toLowerCase().startsWith(sha);
}

/**
 * True when the branch is on its target AND the harness recorded that tip as a merge on the card
 * (card.merges), with no humanQA question still open. An ancestor branch with no recorded merge (no commits,
 * or work lost) is not shipped work, and an open question means Lime has not signed off.
 */
function integratedWithRecordedMerge(card: Record<string, unknown>, repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (hasOpenHumanQA(card) || !branchIntegratedIn(repo, branch, target, gitCmd)) return false;
  const tip = resolveCommit(repo, `refs/heads/${branch}`, gitCmd);
  return !!tip && mergesOf(card).some((link) => recordedShaNamesTip(link.sha, tip));
}

/** True when the attested merge `landed` holds this branch's work: it came after the branch forked from `target`, and
 *  every commit the branch adds has a commit between the fork and `landed` with the same patch id or, for a rebase with
 *  a conflict fix (card 2098), the same subject. An unrelated older sha on the target does not cover the branch. */
function attestedMergeCoversBranch(repo: string, branch: string, target: string, landed: string, gitCmd: typeof defaultGit): boolean {
  const tip = gitCmd(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  if (tip.status !== 0) return false;
  const fork = gitCmd(repo, ['merge-base', tip.stdout.trim(), target]);
  if (fork.status !== 0) return false;
  const base = fork.stdout.trim();
  if (base === landed || gitCmd(repo, ['merge-base', '--is-ancestor', base, landed]).status !== 0) return false;
  const commitsOf = (range: string): { patch: string | null; subject: string }[] | null => {
    const out = gitCmd(repo, ['log', '--no-merges', '--format=%H%x09%s', range]);
    if (out.status !== 0) return null;
    return out.stdout.split('\n').filter(Boolean).map((line) => {
      const [sha, ...rest] = line.split('\t');
      return { patch: patchIdOf(repo, sha, gitCmd), subject: rest.join('\t') };
    });
  };
  const own = commitsOf(`${base}..${tip.stdout.trim()}`);
  const onTarget = commitsOf(`${base}..${landed}`);
  if (!own || !onTarget || own.length === 0) return false;
  return own.every((c) => onTarget.some((t) => (c.patch !== null && t.patch === c.patch) || t.subject === c.subject));
}

/** True when the card's recorded merge is on `target` and every commit the branch holds past `target` is a harness park
 *  commit: leftover work from the next card, which a close never merges (card 2061). */
function parkedOnlyPastRecordedMerge(card: Record<string, unknown> | null, repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (!recordedMergeOnTarget(card, repo, target, gitCmd)) return false;
  const past = gitCmd(repo, ['log', '--format=%s', `${target}..refs/heads/${branch}`]);
  if (past.status !== 0) return false;
  const subjects = past.stdout.split('\n').filter(Boolean);
  return subjects.length > 0 && subjects.every(isParkCommitSubject);
}

/** True when every commit HEAD holds beyond `target` has a patch-identical commit on `target` (`git cherry` marks each '-'),
 *  so a cherry-pick landed the handoff under new shas. A merge commit has no single patch, so it counts as not landed. */
function tipPatchesOnTarget(repo: string, target: string, head: string, gitCmd: typeof defaultGit): boolean {
  if (!repo || !existsSync(repo)) return false;
  const merges = gitCmd(repo, ['rev-list', '--count', '--merges', `${target}..${head}`]);
  if (merges.status !== 0 || merges.stdout.trim() !== '0') return false;
  const cherry = gitCmd(repo, ['cherry', target, head]);
  if (cherry.status !== 0) return false;
  const lines = cherry.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('- '));
}

/** Identity of a branch's patch set past its target: sha1 of the ordered patch-id list. A rebase onto a moved target keeps
 *  it; a changed, added, dropped or reordered commit changes it. Undefined when it cannot be known. Never throws. */
export function patchKeyOf(repo: string, tip: string, target: string, gitCmd: typeof defaultGit = defaultGit): string | undefined {
  const ids = orderedPatchIds(repo, tip, target, gitCmd);
  return ids ? createHash('sha1').update(ids.join('\n')).digest('hex') : undefined;
}

/** True when the card's reviewPassed names this branch tip: the Boss reviewed exactly this head, or (card 5585) the
 *  tip is the accepted head replayed on the target (compareRebase), unless that head was declined. */
function reviewPassedAt(card: Record<string, unknown> | null, tip: string, branch: string, gitCmd: typeof defaultGit, repo: string): boolean {
  const rp = card?.reviewPassed;
  if (!isRaw(rp) || typeof rp.head !== 'string') return false;
  if (typeof rp.branch === 'string' && rp.branch !== branch) return false;
  const head = resolveCommit(repo, rp.head, gitCmd);
  if (head && head === tip) return true;
  if (typeof rp.branch !== 'string' || typeof rp.target !== 'string' || !head) return false;
  const decline = card?.replayDecline;
  if (isRaw(decline) && decline.head === rp.head) return false;
  const match = compareRebase(repo, head, tip, rp.target, gitCmd).kind;
  return match === 'same-patches' || (match === 'clean-rebase' && !holdsUnseenCommit(repo, head, tip, rp.target, gitCmd));
}

/** reviewPassedAt for a merge named by its branch ref: a review accepted at this head is the one an art card waits for. */
function reviewPassedAtRef(card: Record<string, unknown>, at: LookAt): boolean {
  const gitCmd = at.gitCmd ?? defaultGit;
  const tip = resolveCommit(at.repo, at.head, gitCmd);
  return !!tip && reviewPassedAt(card, tip, at.head.replace(/^refs\/heads\//, ''), gitCmd, at.repo);
}

/** True when the card's reviewPassed names its typed branch's tip right now (card 2182): a held done at that head can merge. */
export function cardReviewPassedAtTip(card: Record<string, unknown>, deps?: HarnessFfMergeDeps): boolean {
  const ready = isRaw(card.testsReady) ? card.testsReady : null;
  const named = [card.branch, ready?.branch].find((b): b is string => typeof b === 'string' && isValidBranch(b));
  const kind = resolveRepoKind(card, '', null, deps?.repos);
  if (!named || !kind) return false;
  const repo = deps?.repos?.[kind] || '';
  const gitCmd = deps?.git || defaultGit;
  const tip = resolveCommit(repo, `refs/heads/${named}`, gitCmd);
  return !!tip && reviewPassedAt(card, tip, named, gitCmd, repo);
}

/** True when the card's typed branch (its branch, else its testsReady branch) is already merged, as recorded on the card. */
export function cardBranchIntegrated(card: Record<string, unknown>, deps?: HarnessFfMergeDeps): boolean {
  const ready = isRaw(card.testsReady) ? card.testsReady : null;
  const named = [card.branch, ready?.branch].find((b): b is string => typeof b === 'string' && isValidBranch(b));
  const kind = resolveRepoKind(card, '', null, deps?.repos);
  if (!named || !kind) return false;
  const repo = deps?.repos?.[kind] || '';
  const gitCmd = deps?.git || defaultGit;
  const target = targetBranch(kind, deps?.bases);
  if (!target) return false;
  return integratedWithRecordedMerge(card, repo, named, target, gitCmd) || cherryPickedWithRecordedMerge(card, repo, named, target, gitCmd)
    || resolvedLandedWithRecordedMerge(card, repo, named, target, gitCmd);
}

/** True when the branch landed on its target by cherry-pick (new shas): every commit past the target has a patch-identical
 *  one on it, and a merge recorded on the card names a landed commit with the branch tip's patch. */
function cherryPickedWithRecordedMerge(card: Record<string, unknown>, repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (hasOpenHumanQA(card)) return false;
  const tip = resolveCommit(repo, `refs/heads/${branch}`, gitCmd);
  return !!tip && tipPatchesOnTarget(repo, target, tip, gitCmd) && recordedMergeOnTarget(card, repo, target, gitCmd, tip) !== null;
}

/** True when the gate resolved a conflict on this branch's tip and the resolved commit is on `target` with a merge recorded on the card
 *  naming it: the branch's own commits have no patch-identical twin there (the resolution changed them), but this is their landing. */
function resolvedLandedWithRecordedMerge(card: Record<string, unknown>, repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (hasOpenHumanQA(card)) return false;
  const tip = resolveCommit(repo, `refs/heads/${branch}`, gitCmd);
  if (!tip) return false;
  return gateResolutionsOf(card).some((r) => r.original.toLowerCase() === tip.toLowerCase()
    && gitCmd(repo, ['merge-base', '--is-ancestor', r.resolved, target]).status === 0
    && mergesOf(card).some((link) => recordedShaNamesTip(link.sha, r.resolved)));
}

/** True when the latest visual answer is anything but an approve: the work was sent back, so the reworked stills or video
 *  still owe Lime a look and a later approved ask releases the hold. */
function latestVisualAnswerNotApproved(card: Record<string, unknown>): boolean {
  const last = latestVisualAnswer(card);
  return !!last && !visualAnswerApproves(last);
}

/** Git's own merge of the target into the branch, with no hand edit: it brings in nothing of the card's work. */
function isCleanTargetMerge(repo: string, sha: string, parents: string[], target: string, gitCmd: typeof defaultGit): boolean {
  if (parents.length !== 2 || gitCmd(repo, ['merge-base', '--is-ancestor', parents[1], target]).status !== 0) return false;
  const replayed = gitCmd(repo, ['merge-tree', '--write-tree', parents[0], parents[1]]);
  const tree = gitCmd(repo, ['rev-parse', '--verify', '-q', `${sha}^{tree}`]);
  return replayed.status === 0 && tree.status === 0 && replayed.stdout.split('\n')[0].trim() === tree.stdout.trim();
}

/** Card 655: true only when Lime's latest answered visual ask approved AND every commit in target..head was there when it was
 *  asked (committer date), or is a clean merge of the target. Amend, squash, fixup and rebase rewrite the committer date, so any
 *  change after the ask drops the approval. Anything unknown (no answeredAt, git failure, empty range, bad date) is false. */
export function visualApprovalCovers(card: Record<string, unknown> | undefined, repo: string, target: string, head: string, gitCmd: typeof defaultGit = defaultGit): boolean {
  const last = card && latestVisualAnswer(card);
  if (!last || !visualAnswerApproves(last)) return false;
  const answeredMs = Date.parse(String(last.answeredAt ?? ''));
  if (!Number.isFinite(answeredMs)) return false;
  const askedMs = Date.parse(String(last.askedAt ?? ''));
  const seenMs = Number.isFinite(askedMs) ? Math.min(askedMs, answeredMs) : answeredMs;
  const log = gitCmd(repo, ['log', '--format=%H %cI %P', `${target}..${head}`]);
  if (log.status !== 0) return false;
  const commits = log.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return commits.length > 0 && commits.every((line) => {
    const [sha, date, ...parents] = line.split(' ');
    return Date.parse(date) <= seenMs || isCleanTargetMerge(repo, sha, parents, target, gitCmd);
  });
}

/** The branch head that would merge, for a hold that Lime's look at it may already answer. */
export interface LookAt { repo: string; target: string; head: string; gitCmd?: typeof defaultGit }

/** A visual-judgment card (or step) waits for Lime's look. An approving visual answer that covers `at.head` is that look, so
 *  nobody asks again; without a head to check it against, the hold stands. */
export function needsLimeApproval(card: Record<string, unknown>, at?: LookAt): boolean {
  if (hasOpenHumanQA(card) || card.approvalRequired === true || latestVisualAnswerNotApproved(card)) return true;
  if (!isVisualGate(card)) return false;
  return !(at?.repo && at.target && at.head && visualApprovalCovers(card, at.repo, at.target, at.head, at.gitCmd));
}

/** The harness measures prompt text growth itself on these cards. */
function measuresPromptText(card: Record<string, unknown> | null | undefined): boolean {
  return card?.project === 'PokeCamp' && !netHigherApproved(card) && !tokensHasApproval(card.tokens);
}

/** Lime's recorded approval covers the branch tip, as the merge judges it. A later head is carried only while it adds nothing
 *  past the head the approval was measured at (findingFixFrom, else the approved head). */
function limeStillCovers(card: Record<string, unknown>, repo: string, target: string, branch: string, gitCmd = defaultGit): boolean {
  return limeApprovalCovers(card, repo, target, `refs/heads/${branch}`, branch, !measuresPromptText(card) || addsNothingPastApproval(repo, target, branch, card.limeApproval, gitCmd));
}

type HeldWork = { repo?: string; target?: string; branch?: string; head?: string };

/** The harness's own open "send it to a reviewer?" asks. A review accept answers them; nothing else does. */
function reviewerAsksOpen(task: HiveTask): NonNullable<HiveTask['humanQA']> {
  return (task.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt && e.askedBy === 'harness' && isReviewerAskText(task.id, e.q));
}

/** When an approval of Lime's covers the work and only an open question keeps the hold, that question. */
export function questionStillHolding(card: Record<string, unknown>, of: HeldWork, accepted: boolean): string | undefined {
  const task = card as unknown as HiveTask;
  const answered = accepted ? reviewerAsksOpen(task) : [];
  const open = (task.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt && !answered.includes(e));
  if (!open.length) return undefined;
  const without = { ...card, humanQA: (task.humanQA ?? []).filter((e) => !open.includes(e)) };
  return approvalAnswersHold(without, of, accepted) ? String(open[0].q).split('\n')[0] : undefined;
}

/** Null while Lime still owes an answer, else what to write beside lifting the hold. On accepted work the harness's open
 *  reviewer asks never count against the approval and are withdrawn with the hold. */
export function approvalAnswersHold(card: Record<string, unknown>, of: HeldWork, accepted = true): { humanQA?: HiveTask['humanQA'] } | null {
  const { repo, target = '', branch } = of;
  if (!repo || !branch) return null;
  const task = card as unknown as HiveTask;
  const moot = accepted ? reviewerAsksOpen(task) : [];
  const now = new Date().toISOString();
  const left = moot.reduce((t, ask) => ({ ...t, humanQA: retireAsk(t, ask.q, now, 'Withdrawn: the reviewer accepted the work.') ?? t.humanQA }), task);
  const raw = left as unknown as Record<string, unknown>;
  if (!limeStillCovers(raw, repo, target, branch)) return null;
  if (needsLimeApproval({ ...raw, approvalRequired: false }, { repo, target, head: of.head || `refs/heads/${branch}` })) return null;
  return moot.length ? { humanQA: left.humanQA } : {};
}

/** Each hold that keeps the card waiting on Lime, by name, so a refusal says which one is still set. */
export function approvalHolds(card: Record<string, unknown>): string[] {
  const holds: string[] = [];
  if (hasOpenHumanQA(card)) holds.push('an open ask to Lime');
  if (card.approvalRequired === true) holds.push(card.netHigherHeld === true ? 'approvalRequired (the net-higher hold)' : 'approvalRequired');
  if (card.kind === 'visual-judgment') holds.push('kind visual-judgment');
  if (cardSteps(card).some((step) => step.kind === 'visual-judgment')) holds.push('a visual-judgment step');
  if (latestVisualAnswerNotApproved(card)) holds.push('Lime\'s latest visual answer is not an approval');
  if (declaresNetHigher(card)) holds.push('tokens net higher without limeApproval');
  return holds;
}

/** True when the only hold left is an approvalRequired that Lime's recorded tokens approval already answers. */
function approvedButStillHeld(card: Record<string, unknown>): boolean {
  return card.approvalRequired === true && tokensHasApproval(card.tokens) && !hasOpenHumanQA(card)
    && approvalHolds({ ...card, approvalRequired: false }).length === 0;
}

export function approvalHoldInstruction(card: { approveAction?: unknown }): string {
  if (approvedButStillHeld(card as Record<string, unknown>)) return 'Lime already approved it (tokens.limeApproval): clear approvalRequired instead of asking again.';
  return card.approveAction
    ? 'Use the existing ask_lime on_approve merge action.'
    : 'Ask Lime with ask_lime and an on_approve merge action.';
}

/** False when handleHarnessFfMerge would return before its first git call (no done, no card, no repo for the card's
 *  kind, or a missing configured repo), so the router evaluates it in place rather than in the merge child (card 3045).
 *  Mirrors that function's opening exits; true whenever it cannot tell. */
export function ffMergeRunsGit(sender: string, msg: HiveMessageLike, tasks: readonly unknown[], deps: HarnessFfMergeDeps, wakeCardIds: readonly string[] = []): boolean {
  if (msg.act !== 'done') return false;
  const text = doneMessageText(msg);
  const card = resolveDoneCard(sender, msg, tasks, wakeCardIds).card;
  if (!card) return false;
  const repos = deps.repos ?? {};
  const kind = resolveRepoKind(card, text, null, repos);
  // A reviewed card whose project left the repo map holds loudly in the merge path (changed since review).
  if (!kind) return isRaw(card.reviewPassed) || existsSync(repos.GT || '') || existsSync(repos.HoHo || '');
  const repo = repos[kind] || '';
  if (typeof card.project === 'string' && card.project.trim() && mergeRepoProblem(kind, repo)) return false;
  return !!repo;
}

/** The approval-pending refusal: the holds still set, then what to do about them. */
export function approvalPendingReason(card: Record<string, unknown>): string {
  const holds = approvalHolds(card);
  return `${APPROVAL_PENDING}${holds.length ? ` (held by: ${holds.join('; ')})` : ''}. ${approvalHoldInstruction(card)}`;
}

/**
 * Fix-forward (card 4161): a card whose recorded branch already landed on the target is redone on a fresh branch, often by
 * another worker. A done from the card's assignee that names its own existing, unmerged `<worker>/` branch makes that
 * branch the card's merge branch; the old merged branch no longer wins. Returns that branch, or null.
 */
export function fixForwardBranch(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps: HarnessFfMergeDeps | undefined,
  roster: readonly RosterEntry[] | undefined,
  wakeCardIds: readonly string[] = []
): { branch: string; card: Record<string, unknown> } | null {
  if (msg.act !== 'done') return null;
  const card = resolveDoneCard(sender, msg, tasks, wakeCardIds).card as Record<string, unknown> | null;
  if (!card || cardOwner(card as never) !== sender) return null;
  const kind = resolveRepoKind(card, doneMessageText(msg), null, deps?.repos);
  const repo = kind ? (deps?.repos ?? {})[kind] || '' : '';
  if (!kind || !repo || !existsSync(repo)) return null;
  const gitCmd = deps?.git || defaultGit;
  const target = targetBranch(kind, deps?.bases);
  if (!target || !recordedMergeOnTarget(card, repo, target, gitCmd)) return null;
  const ready = isRaw(card.testsReady) ? card.testsReady : null;
  const old = [card.branch, card.resolvedBranch, ready?.branch].filter((b): b is string => typeof b === 'string' && isValidBranch(b)).map(cleanBranch);
  // Only when every branch the card recorded is gone or merged: a card with live unmerged work keeps its branch.
  if (old.some((b) => branchExists(repo, b, '', gitCmd) && !branchIntegratedIn(repo, b, target, gitCmd))) return null;
  const prefixes = workerBranchPrefixes(sender, roster);
  const claim = doneBranchClaims(msg)
    .filter((c) => prefixes.some((p) => c.toLowerCase().startsWith(`${p}/`)))
    .map(cleanBranch)
    .find((b) => isValidBranch(b) && !old.includes(b) && branchExists(repo, b, '', gitCmd) && !branchIntegratedIn(repo, b, target, gitCmd));
  return claim ? { branch: claim, card } : null;
}

/** The card a done's subject names when it resolves to none of the sender's cards and another agent holds it, else null. */
function foreignDoneCard(sender: string, msg: HiveMessageLike, tasks: readonly unknown[], wakeCardIds: readonly string[]): { id: string; assignee: string } | null {
  if (msg.act !== 'done' || resolveDoneCard(sender, msg, tasks, wakeCardIds).card) return null;
  const subject = String((msg as { subject?: unknown }).subject ?? '');
  for (const t of tasks as readonly Record<string, unknown>[]) {
    if (t && typeof t.id === 'string' && typeof t.assignee === 'string' && t.assignee !== sender && subject.includes(t.id)) return { id: t.id, assignee: t.assignee };
  }
  return null;
}

/** Handles a worker's done message for GT/HoHo/Camp auto-ff-merge; a fix-forward done merges its own new branch (card 4161). */
export function handleHarnessFfMerge(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps?: HarnessFfMergeDeps,
  roster?: readonly RosterEntry[],
  closing = false,
  campSuite?: CampSuiteEvidence,
  dryRun = false,
  expectedHead?: string,
  wakeCardIds: readonly string[] = []
): HarnessFfMergeOutcome | null {
  const ff = fixForwardBranch(sender, msg, tasks, deps, roster, wakeCardIds);
  if (!ff) {
    const other = foreignDoneCard(sender, msg, tasks, wakeCardIds);
    if (other) {
      return { kind: 'refused', ok: false, refused: true, repo: '', branch: '', target: '', cardId: other.id, reason: `the done names card ${other.id}, which is assigned to ${other.assignee}, not ${sender}: only the assignee's done merges it` };
    }
  }
  const useTasks = ff ? tasks.map((t) => ((t as { id?: unknown } | null)?.id === ff.card.id ? { ...ff.card, branch: ff.branch } : t)) : tasks;
  const out = handleHarnessFfMergeOn(sender, msg, useTasks, deps, roster, closing, campSuite, dryRun, expectedHead, wakeCardIds);
  // Card loaqco: a done held by the review gate or queued for the suite keeps the branch too, so the later close merges it.
  const keeps = !!out && (out.kind === 'passed' || out.kind === 'pending-suite' || (out.kind === 'skipped' && out.reviewGate === true));
  return ff && out && keeps ? ({ ...out, fixForwardBranch: ff.branch } as HarnessFfMergeOutcome) : out;
}

/** Handles a worker's done message for GT/HoHo/Camp auto-ff-merge.
 *  Returns null when message is not a GT/HoHo/Camp done message with a branch head.
 */
function handleHarnessFfMergeOn(
  sender: string,
  msg: HiveMessageLike,
  tasks: readonly unknown[],
  deps?: HarnessFfMergeDeps,
  roster?: readonly RosterEntry[],
  closing = false,
  campSuite?: CampSuiteEvidence,
  dryRun = false,
  expectedHead?: string,
  wakeCardIds: readonly string[] = []
): HarnessFfMergeOutcome | null {
  if (msg.act !== 'done') return null;

  const text = doneMessageText(msg);
  // The card is the same one the done-routing resolved (card 1899): the wake's cards are a fact, not text.
  const card = resolveDoneCard(sender, msg, tasks, wakeCardIds).card;
  // Only the assignee's handoff on its own card runs the gates; an unattributed report is no handoff.
  if (!card) return null;
  const campClose = closing && resolveRepoKind(card, text) === 'Camp';
  const engine = campToolEngine(roster?.find((a) => a.id === sender)?.provider);
  const finishCard = campToolCall('finish_card', engine);

  const gitCmd = deps?.git || defaultGit;
  const repos = deps?.repos ?? {};
  const gtRepo = repos.GT || '';
  const hohoRepo = repos.HoHo || '';

  // Resolve the repo kind from the card's project or the text, never from a branch the prose names.
  let kind = resolveRepoKind(card, text, null, repos);
  if (!kind) {
    // An unscoped card: the repo where its typed branch exists decides the kind.
    if (existsSync(gtRepo) && typedMergeBranch(gtRepo, card, sender, roster, gitCmd)) kind = 'GT';
    else if (existsSync(hohoRepo) && typedMergeBranch(hohoRepo, card, sender, roster, gitCmd)) kind = 'HoHo';
  }

  const cardId = typeof card?.id === 'string' ? card.id : undefined;
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  const rp = isRaw(card.reviewPassed) ? card.reviewPassed : null;
  // A replay that goes back to review is judged like a worker's done; it stays bound to its card as a replay (card 4946).
  const replay = (msg as { replay?: unknown }).replay === true && (msg as { beforeReview?: unknown }).beforeReview !== true;
  // An accepted done replays against live projects.json (card 1240): a repo or base that changed since the review, or a
  // project that lost its repo, holds with nothing merged rather than merging the reviewed branch somewhere else.
  if (replay && rp && project && typeof rp.repo === 'string' && rp.repo) {
    const nowRepo = kind ? repos[kind] || '' : '';
    const nowTarget = kind ? targetBranch(kind, deps?.bases) : '';
    const was = typeof rp.target === 'string' ? rp.target : '';
    if (!nowRepo || canonicalPath(nowRepo) !== canonicalPath(rp.repo) || !nowTarget || (was && was !== nowTarget)) {
      return {
        kind: 'refused', ok: false, refused: true, configError: true, project: kind ? projectForKind(kind) : project, repo: nowRepo || rp.repo,
        branch: typeof rp.branch === 'string' ? rp.branch : '', target: was || nowTarget, cardId,
        reason: `${PROJECTS_FILE} changed since review: ${project} was ${rp.repo} @ ${was || '?'}, now ${nowRepo || 'no repo'} @ ${nowTarget || 'no base'}; nothing merged`
      };
    }
  }

  if (!kind) return null; // Not a GT, HoHo, Camp or other projects.json repo task
  const repo = repos[kind] || '';
  const target = targetBranch(kind, deps?.bases);
  // A project card merges into the repo projects.json names for its project. A named repo missing from disk is the
  // config's fault, not the worker's branch: a config error naming the entry (card 2427).
  const configProblem = project ? mergeRepoProblem(kind, repo) : null;
  if (configProblem) {
    return { kind: 'refused', ok: false, refused: true, configError: true, project: projectForKind(kind), repo, branch: typedCardBranches(card)[0] ?? '', target, reason: configProblem, cardId };
  }
  if (repo && !target) {
    return {
      kind: 'refused', ok: false, refused: true, configError: true, project: projectForKind(kind), repo, branch: typedCardBranches(card)[0] ?? '', target, cardId,
      reason: `the ${projectForKind(kind)} entry in ${PROJECTS_FILE} has no "base": add a "base" branch to it so its cards can merge`
    };
  }
  // The reviewed head is what merges (card 1240): a replay whose branch moved past it, or is gone, holds and names why.
  if (repo && replay && rp && typeof rp.branch === 'string' && typeof rp.head === 'string' && rp.head) {
    const now = resolveCommit(repo, `refs/heads/${rp.branch}`, gitCmd);
    const reviewed = resolveCommit(repo, rp.head, gitCmd);
    const landed = !!reviewed && gitCmd(repo, ['merge-base', '--is-ancestor', reviewed, `refs/heads/${target}`]).status === 0;
    if (!now && !landed) {
      return { kind: 'refused', ok: false, refused: true, repo, branch: rp.branch, target, cardId, reason: `${rp.branch} is gone since review (reviewed at ${rp.head.slice(0, 8)}), so nothing merged: restore the branch at the reviewed head and send a done` };
    }
    if (now && now !== reviewed && !reviewPassedAt(card, now, rp.branch, gitCmd, repo)) {
      const added = gitCmd(repo, ['log', '--format=%s', `${reviewed}..${now}`]);
      const subjects = added.status === 0 ? String(added.stdout).split('\n').map((s) => s.trim()).filter(Boolean) : [];
      return { kind: 'refused', ok: false, refused: true, repo, branch: rp.branch, target, cardId, movedSinceReview: { reviewed: rp.head, head: now, added: subjects }, reason: `${rp.branch} moved since review: ${rp.head.slice(0, 8)} -> ${now.slice(0, 8)}, so nothing merged: send a done at ${now.slice(0, 8)} so the reviewer sees what merges` };
    }
  }
  if (!repo) return null;
  // A done merges only a typed branch of its card (the card's branch, its resolved branch, the worker's own
  // <worker>/<card id> branch, or its testsReady branch), never a branch or a hash its prose names.
  const typed = typedMergeBranch(repo, card, sender, roster, gitCmd, closing ? target : undefined, target);
  const branch = landableBranch(repo, card, msg, typed, target, gitCmd, closing);
  if (!branch) {
    // A merge done by hand or by the merge tool is on the target already: a close has nothing left to merge (card 1962).
    const landed = closing ? recordedMergeOnTarget(card, repo, target, gitCmd) : null;
    if (landed) {
      return { kind: 'skipped', ok: false, skipped: true, repo, branch: '', target, reason: `${cardId ?? 'the card'}'s recorded merge ${landed.slice(0, 9)} is already on ${target}`, cardId, alreadyMerged: true, head: landed };
    }
    const declared = [...new Set(typedCardBranches(card))];
    // A non-close done whose branch is missing or was never typed is a handoff that cannot merge: refuse it back to
    // the worker with the reason, never drop it silently.
    if (!campClose && (declared.length > 0 || BRANCH_CLAIM.test(text))) {
      const own = `${workerBranchPrefixes(sender, roster)[0]}/${cardId ?? '<card id>'}`;
      const skipped = skippedCardBranches(repo, card, sender, roster, gitCmd);
      const missing = declared.filter((b) => !branchExists(repo, b, '', gitCmd));
      const reason = skipped.length > 0
        ? `${skipped.map((b) => `${b} @ ${resolveCommit(repo, `refs/heads/${b}`, gitCmd)?.slice(0, 8)}`).join(' and ')} in ${repo} ${skipped.length > 1 ? 'are each' : 'is'} under another worker's name and no review accepted ${skipped.length > 1 ? 'their tips' : 'its tip'}, so nothing can merge: put your work on ${own} (git checkout -b ${own}), then call ${finishCard} again`
        : missing.length > 0
        ? `${missing.join(' or ')} ${missing.length > 1 ? 'do' : 'does'} not exist in ${repo}, so nothing can merge: put your work on ${missing[0]} (git checkout -b ${missing[0]}), then call ${finishCard} again`
        : `card ${cardId ?? '?'} has no ${declared.length > 0 ? 'branch with work to merge' : 'typed branch'}, so nothing can merge: put your work on ${own} (git checkout -b ${own}, or if that branch exists, check it out and merge your work into it), then call ${finishCard} again`;
      return { kind: 'refused', ok: false, refused: true, repo, branch: declared[0] ?? `${sender}/${cardId ?? ''}`, target, reason, cardId };
    }
    if (!campClose) return null; // No typed branch: the report is not a merge handoff
    return {
      kind: 'refused',
      ok: false,
      refused: true,
      repo,
      branch: '',
      target,
      reason: `${cardId ?? 'the card'} names no branch this close can merge: set its branch or testsReady branch, or ${sender}'s own ${sender}/${cardId ?? '<card id>'} branch must exist`,
      cardId
    };
  }
  // A card's declared branch can be an earlier round's; the close always merges its typed branch.
  const declaredNames = [card?.branch, card?.resolvedBranch].filter((b): b is string => typeof b === 'string').map(cleanBranch);
  const declared = campClose || branch !== typed || declaredNames.includes(branch);

  const skip = (reason: string, flag: { alreadyMerged?: true; landedUnrecorded?: true; awaitsReview?: true; notOwner?: true; head?: string } = {}): HarnessFfMergeOutcome => ({ kind: 'skipped', ok: false, skipped: true, repo, branch, target, reason, cardId, ...flag });

  if (card?.merge === false) return skip(`card ${cardId} was closed as dropped (merge: false)`);
  if (card?.status === 'done') return skip(`card ${cardId} is already closed`);
  // The Boss's close attests its own merge link (mergesAppend on the close patch): a sha on the target means the work
  // landed by another route, so the close has nothing left to merge. An earlier link on the card does not count (card 2049),
  // and the link must hold this branch's commits: an unrelated sha on the target is not this card's landing.
  const attested = closing && Array.isArray(card?.closeAttestedMerges) ? card.closeAttestedMerges as unknown[] : [];
  const attestedLanded = attested.map((link) => recordedMergeOnTarget({ ...card, merges: [link] }, repo, target, gitCmd))
    .find((sha): sha is string => !!sha && attestedMergeCoversBranch(repo, branch, target, sha, gitCmd)) ?? null;
  if (attestedLanded) return skip(`the close records merge ${attestedLanded.slice(0, 9)}, already on ${target}`, { alreadyMerged: true, head: attestedLanded });
  // The done names its own branch: one of the worker's that is not the branch this merge picked means the merge would
  // land other work than the done reports, so it is refused naming both (card 2398).
  const prefixes = workerBranchPrefixes(sender, roster);
  const ownClaims = doneBranchClaims(msg).filter((c) => prefixes.some((p) => c.toLowerCase().startsWith(`${p}/`)));
  // When the pick had nothing to land, an own claim with nothing to land either does not hold the other branch back.
  // Another worker's branch is such a pick too (an accept or a takeover un-staled it).
  const competes = (c: string): boolean => (branch === typed && !isAnotherWorkersBranch(branch, sender, roster)) || gitCmd(repo, ['merge-base', '--is-ancestor', `refs/heads/${cleanBranch(c)}`, target]).status === 1;
  if (ownClaims.some(competes) && !ownClaims.some((c) => cleanBranch(c).toLowerCase() === branch.toLowerCase())) {
    return {
      kind: 'refused', ok: false, refused: true, repo, branch, target, cardId,
      reason: `the done names ${ownClaims.join(' and ')} as its branch, but card ${cardId ?? '?'} merges ${branch}; check out ${branch}, merge your work into it and call ${finishCard} again; if ${branch} is not this card's work, tell the Boss`
    };
  }
  const elsewhere = closing ? null : acceptedElsewhere(repo, card, branch, target, gitCmd, engine);
  if (elsewhere) return { kind: 'refused', ok: false, refused: true, repo, branch, target, cardId, reason: elsewhere };
  if (campClose && parkedOnlyPastRecordedMerge(card, repo, branch, target, gitCmd)) {
    return skip(`${cardId ?? 'the card'}'s recorded merge is already on ${target}; ${branch} holds only harness park commits past it`, { alreadyMerged: true });
  }

  const decisionQuestion = msg.needsBossDecision && typeof msg.needsBossDecision === 'object'
    && typeof (msg.needsBossDecision as { q?: unknown }).q === 'string'
    ? ((msg.needsBossDecision as { q: string }).q).trim()
    : '';
  if (!closing && (msg.partial === true || decisionQuestion)) {
    const reason = msg.partial === true && decisionQuestion
      ? 'worker marked done as partial and requested a Boss decision'
      : msg.partial === true
        ? 'worker marked done as partial'
        : 'worker requested a Boss decision before merge';
    return {
      kind: 'skipped',
      ok: false,
      skipped: true,
      repo,
      branch,
      target,
      reason,
      cardId,
      reviewGate: true,
      partialHold: true,
      ...(decisionQuestion ? { decisionQuestion } : {})
    };
  }

  // Card 4946: a rule edit makes a new head, which would void Lime's approval, a visual PASS and the review, so this runs before
  // all three. An expected head already passed here in this attempt's dry run.
  if (card && !expectedHead && existsSync(repo)) {
    const tipSha = (): string => resolveBranchTipSha(repo, branch, gitCmd) ?? '';
    const held = ruleHoldReason({ repo, targetRef: `refs/heads/${target}`, branchRef: `refs/heads/${branch}`, ruleChecks: Array.isArray(card.ruleChecks) ? card.ruleChecks : [], assignee: ruleWorker(card), skips: deps?.ruleSkips?.[resolve(repo)], git: deps?.git, run: deps?.wikilinkRun, log: (m) => { console.warn(`[ruleCheck] ${m}`); deps?.land?.log({ kind: 'rule-check-skipped', id: cardId, head: tipSha(), reason: m }); } });
    if (held) return { ...skip(`card ${cardId} is held: ${held.reason}`), ruleHold: { entries: held.entries, head: tipSha(), repo, branch, ...(held.wikilink ? { wikilink: true } : {}) } } as HarnessFfMergeOutcome;
  }

  // The harness measures prompt text growth itself: a worker's net lower or same cannot hide a positive delta (card 1977).
  // It measures the exact head being merged, so a rebase or amend after the done is re-priced here (card 2200).
  const measure = measuresPromptText(card);
  const measured = measure ? promptTextDelta(repo, target, branch, gitCmd) : 0;
  const rederived = measure ? deriveDiffTokens(repo, target, branch, gitCmd) : undefined;
  const tokens = rederived && JSON.stringify(rederived) !== JSON.stringify(card?.tokens) ? rederived : undefined;
  // A head the harness cannot price (it cannot render, or it changes wake, mail or nudge code) cannot keep a net the harness
  // derived from an earlier head: Lime looks at it.
  const unmeasured = measure && ((rederived === undefined && harnessDerivedTokens(card?.tokens)) || renderBrokenByBranch(repo, target, branch, measured, gitCmd));
  const promptDelta = measured ?? 0;
  // A hold the harness set for prompt growth is re-derived per done: no growth now lifts it (card stickyappr).
  const liftHold = !!card && card.project === 'PokeCamp' && !tokensHasApproval(card.tokens) && measured !== undefined && staleDerivedHold(card, measured);
  // A dry run only reads the gate; the ledger changes on the real merge attempt.
  if (liftHold && !dryRun) deps?.liftNetHold?.(card.id as string);
  const rawGate = promptDelta > 0 || unmeasured ? APPROVAL_PENDING : reviewGateReason(liftHold ? withoutDerivedHold(card) : card, text, deps, sender, { repo, target, head: `refs/heads/${branch}`, gitCmd });
  // Lime's recorded merge approval covers the head she approved and a rebase of it (same patch ids); an open question stays a hold (card 2157).
  const gate = rawGate === APPROVAL_PENDING && card && !hasOpenHumanQA(card) && limeStillCovers(card, repo, target, branch, gitCmd) ? null : rawGate;
  // An approval hold has nothing left to approve once the branch is already on its target with a recorded merge.
  const onTarget = gate === APPROVAL_PENDING && integratedWithRecordedMerge(card ?? {}, repo, branch, target, gitCmd);
  if (gate && !onTarget && (!closing || gate === APPROVAL_PENDING)) {
    return { ...skip(gate), reviewGate: true, ...(promptDelta > 0 ? { promptDelta } : {}), ...(tokens ? { tokens } : {}) } as HarnessFfMergeOutcome;
  }

  // The card's own testsReady branch is the tests-first handoff the assignee implements on.
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  const handedOff = ready?.branch === branch;
  const owner = branchOwner(branch, sender, roster);
  if (!declared && !handedOff && owner && !takesOver(card, cardId, branch, sender, text, repo, gitCmd)) {
    const own = `${workerBranchPrefixes(sender, roster)[0]}/${cardId ?? '<card id>'}`;
    return skip(`${branch} belongs to ${owner}, not to ${sender}, so nothing merged: put your commits on ${own} (git checkout -b ${own} ${branch}, or check ${own} out and merge ${branch}), then call ${finishCard} again`, { notOwner: true });
  }

  // A tests-first handoff is red on purpose and waits for the Boss to accept the tests.
  if (ready && typeof ready.head === 'string') {
    const tip = branchTip(repo, branch, text, gitCmd);
    const testsHead = resolveCommit(repo, ready.head, gitCmd);
    if (tip && testsHead && tip === testsHead) {
      // Tests and fix in one commit: the head is the finished work once the merge is recorded or the review passed there.
      if (integratedWithRecordedMerge(card ?? {}, repo, branch, target, gitCmd)) {
        return skip(`${branch} at testsReady head ${ready.head} is already on ${target} with a recorded merge`, { alreadyMerged: true });
      }
      if (!reviewPassedAt(card, tip, branch, gitCmd, repo)) {
        // A cherry-pick lands new shas, so the tip is never an ancestor: the handoff is on the target by patch id,
        // and the merge tool's recorded landed sha (card.merges) is what names it (card 2015).
        const cherryLanded = tipPatchesOnTarget(repo, target, testsHead, gitCmd);
        if (cherryLanded && recordedMergeOnTarget(card, repo, target, gitCmd, testsHead)) {
          return skip(`${branch} at testsReady head ${ready.head} is already on ${target} as a cherry-pick with a recorded merge`, { alreadyMerged: true });
        }
        if (branchIntegratedIn(repo, branch, target, gitCmd) || cherryLanded) {
          return skip(`${branch} at testsReady head ${ready.head} is already on ${target} but the card records no merge of it: add the merge with mergesAppend {sha, repo, target}, then close again`, { landedUnrecorded: true });
        }
        return skip(`tests-first handoff at testsReady head ${ready.head} awaits Boss review`, { awaitsReview: true });
      }
    }
  }

  // Card 650: a worker done-with-merge on a visual card needs a valid Snivy PASS at the resolved branch tip.
  // It runs after every other hold, so an approval or review hold keeps its own reason; a missing target falls through to its skip.
  let visualCarried: VisualCarry | undefined;
  if (card && !closing && !integratedWithRecordedMerge(card, repo, branch, target, gitCmd)
    && cardNeedsVisualVerdict(card, { repo, worktree: repo, branch, target, head: expectedHead }, gitCmd)) {
    const tip = resolveBranchTipSha(repo, branch, gitCmd);
    const pass = hasValidVisualPass(card, tip, { repo, worktree: repo, branch, target });
    if (pass.ok) visualCarried = pass.carried;
    if (!pass.ok && !missingTarget(repo, target, gitCmd)) {
      return { ...skip(noVisualVerdictInstruction(cardId ?? String(card.id ?? ''), tip, pass.reason)), reviewGate: true, visualVerdictMissing: true } as HarnessFfMergeOutcome;
    }
  }

  const out = evaluateAndExecuteFfMerge({
    repo,
    kind,
    suite: deps?.suites?.[kind],
    branch,
    text,
    cardId,
    card,
    closing,
    // A PokeCamp close finds the branch's tree from git alone, never from a path named in the report.
    target,
    worktree: campClose ? findWorktree(repo, branch, undefined, gitCmd) : undefined,
    campSuite,
    dryRun,
    expectedHead,
    gitCmd,
    land: deps?.land
  });
  return visualCarried && (out.ok || 'pendingSuite' in out) ? { ...out, visualCarried } : out;
}

/** Rebase an idle worker's clean branch onto its target before a close decline reopens the card (card 1889).
 *  The worker is idle: the caller has checked that no card of its is busy. Same checks as the queued rebase. */
export function rebaseIdleWorkerBranch(repo: string, target: string, branch: string, gitCmd = defaultGit): { ok: true; candidate: string } | { ok: false; reason: string } {
  const checkout = checkoutOf(repo, branch, gitCmd);
  if (!checkout || checkout.main) return { ok: false, reason: `${branch} is not checked out in a linked worker worktree` };
  const candidate = resolveCommit(checkout.path, `refs/heads/${branch}`, gitCmd);
  if (!candidate) return { ok: false, reason: `${branch} does not resolve` };
  const base = resolveCommit(repo, `refs/heads/${target}`, gitCmd) ?? '';
  const out = prepareQueuedCampSuite({ repo, base, target, branch, worktree: checkout.path, candidate }, gitCmd);
  if ('rebaseFailure' in out) return { ok: false, reason: out.rebaseFailure };
  if ('result' in out) return { ok: false, reason: out.result.ok ? 'the suite passed but the rebase did not finish' : out.result.reason };
  return { ok: true, candidate: out.candidate };
}

/** The typed close-merge outcome written on a card whose merge waited behind the Camp suite (card 1889): one read
 *  tells the Boss what happened. Merged carries the sha; declined carries the cause and reason; refused the reason. */
export type CloseMergeOutcome =
  | { state: 'merged'; sha: string; at: string }
  | { state: 'declined'; cause: string; reason: string; at: string }
  | { state: 'refused'; reason: string; at: string };

export function closeMergeOutcome(o: {
  at: string;
  merged?: { sha: string };
  declined?: { cause: string; reason: string };
  refused?: string;
}): CloseMergeOutcome {
  if (o.declined) return { state: 'declined', cause: o.declined.cause, reason: o.declined.reason, at: o.at };
  if (o.refused !== undefined) return { state: 'refused', reason: o.refused, at: o.at };
  return { state: 'merged', sha: o.merged?.sha ?? '', at: o.at };
}
