import { gateTargetUpstream, type UpstreamGateDeps } from './targetUpstream';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { campTempDir } from './campTempDir';
import { mergeRepoProblem, projectForKind } from './workspacePaths';
import { landAndPush, type LandDeps, type LandOutcome } from './mergeLandPush';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { mergesOf } from './reviewVerdicts';
import { isArtWorkKind } from '../shared/workKind';
import { cardNeedsVisualVerdict, hasValidVisualPass, noVisualVerdictInstruction, resolveBranchTipSha } from './visualVerdict';
import { cardSteps } from '../shared/cardSteps';
import { cardOwner } from '../shared/settleHandoff';
import { netHigherApproved, netHigherVerdict } from './taskPatch';
import { tokensError, tokensHasApproval, type TokensField } from '../shared/closeFields';
import { peekRenderedPromptChars, prewarmRenderedPrompt, RENDER_PATHS, renderedPromptChars } from './promptRender';
import { classifyApproveAnswer, limeApprovalCovers } from './approvedMerge';
import { GATE_REBASE, GATE_REBASE_ARGS, gateResolutionsOf } from './gateResolution';
import { doneBranchClaims, doneMessageText, resolveDoneCard, senderWorkerName } from './doneCard';
import type { CampSuiteEvidence, CampSuitePlan } from './campMergeSuite';
import { listAiTrailerCommits } from './mergePreflight';
import { runThroughWorktreeRace } from './gitWorktreeRace';
import { withRepoMergeLock } from './repoMergeLock';
import { isParkCommitSubject } from '../shared/parkCommit';
import { isClaudeConfigFence } from './claudeConfigFence';
import { PROJECTS_FILE } from './projects';

export { mentionsCardId } from './doneCard';

export type SupportedRepoKind = 'GT' | 'HoHo' | 'Camp';
/** A merge kind: a legacy kind, or the name of another projects.json project with a repo (card 1240). */
export type RepoKind = SupportedRepoKind | (string & {});

export interface HarnessFfMergeDeps {
  localOnlyAgents?: string[] | (() => string[]);
  gtSuiteInertPaths?: () => unknown; gtGreenCarryMaxFiles?: () => unknown; // the settings, read at each WWR gate job (gtSuiteKey.ts, gtGreenCarry.ts)
  /** The complete repo map (the hive fills it from projects.json, see mergeRepos): a kind left out has no repo. */
  repos?: {
    GT?: string;
    HoHo?: string;
    Camp?: string;
    [kind: string]: string | undefined;
  };
  /** Each kind's base branch from projects.json (mergeProjects); a legacy kind with none uses INTEGRATION_BRANCH. */
  bases?: Record<string, string>;
  git?: (cwd: string, args: string[]) => { status: number; stdout: string; stderr: string };
  /** Card 2232: where a landed target is pushed and a failed push is asked about. Unset in unit tests that merge into a bare fixture. */
  land?: LandDeps;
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

const ACCEPTED_TEST_LINES =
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

export type HarnessFfMergeOutcome =
  | { ok: false; pendingSuite: QueuedCampSuite; repo: string; branch: string; target: string; cardId?: string; requeue?: string; fixForwardBranch?: string }
  | {
      ok: true;
      repo: string;
      branch: string;
      head: string;
      target: string;
      testLine: string;
      cardId?: string;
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
      ok: false;
      repo: string;
      branch: string;
      target: string;
      reason: string;
      gate: 1 | 2 | 3;
      cause: DeclineCause;
      cardId?: string;
      /** The worker commit a camp-suite decline judged, or the tip a failed gate rebase could not land. */
      head?: string;
      /** The failing test names a camp-suite decline reported, typed (empty when the suite could not verify). */
      failing?: readonly string[];
      /** Card 601: the failing tests the target is red on too, so a fix card is filed for them and no others. */
      redOnTarget?: readonly string[];
    }
  | {
      /** The named branch is merged but the worker's worktree is ahead: the Boss must pick the branch. */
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
    }
  | {
      /** Not merged and not a failure: nothing for the worker to redo, so no retry mail. */
      ok: false;
      skipped: true;
      /** Set when a Lime/visual review must happen first; the Boss is mailed. */
      reviewGate?: true;
      /** With reviewGate: the hold is a missing Snivy visual PASS at the tip (card 650); the worker gets the capture instruction. */
      visualVerdictMissing?: true;
      /** Set when a worker's done declared partial scope or requested a Boss decision. */
      partialHold?: true;
      decisionQuestion?: string;
      /** Set when the branch's work is already on the target, so nothing is left unmerged. */
      alreadyMerged?: true;
      /** With an approval hold: the measured rendered prompt delta of the held head, when positive. */
      promptDelta?: number;
      /** With an approval hold: the tokens the merge re-derived at the held head, when they differ from the card's (card 2200). */
      tokens?: TokensField;
      /** Set when a tests-first handoff's tip waits for the Boss's reviewPassed: the done is kept to replay then (card 2182). */
      awaitsReview?: true;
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


/** Each kind's integration branch. Never read from the main tree: a worker can leave it on their own branch. */
export const INTEGRATION_BRANCH: Record<SupportedRepoKind, string> = { GT: 'master', HoHo: 'main', Camp: 'lime/local' };

export interface RosterEntry {
  id: string;
  name?: string;
}

export const defaultGit = (cwd: string, args: string[], input?: string): { status: number; stdout: string; stderr: string } => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input });
  return {
    status: r.status ?? (r.error || r.signal ? 1 : 0),
    stdout: r.stdout ?? '',
    stderr: r.stderr || (r.error ? r.error.message : r.signal ? `git killed by ${r.signal}` : '')
  };
};

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const isRaw = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Resolves whether the task/message targets GT (WWR), HoHo (HoverboardHostile) or Camp (munder-difflin), or, given the
 *  repo map (mergeProjects), the other project whose key the card's project matches by norm (card 1240). */
export function resolveRepoKind(
  card: { project?: unknown; title?: unknown; description?: unknown; fence?: unknown } | null,
  text: string,
  branch?: string | null,
  repos?: Record<string, string | undefined> | null
): RepoKind | null {
  if (isClaudeConfigFence(card?.fence)) return null;
  const proj = typeof card?.project === 'string' ? norm(card.project) : '';
  if (proj === 'wwr' || proj === 'gravitytactics' || proj === 'wheneverwerise') return 'GT';
  if (proj === 'hoverboardhostile' || proj === 'hoho' || proj === 'spheresurvivors') return 'HoHo';
  if (proj === 'pokecamp' || proj === 'camp' || proj === 'munderdifflin') return 'Camp';
  // A card's own project outranks words in its text: a Camp report may mention GT.
  if (proj) return (repos ? Object.keys(repos).find((k) => !!repos[k] && norm(k) === proj) : undefined) ?? null;

  const fullText = [
    typeof card?.title === 'string' ? card.title : '',
    typeof card?.description === 'string' ? card.description : '',
    text,
    branch || ''
  ]
    .filter(Boolean)
    .join('\n');

  const mentionsGT = /\b(?:GT|WWR|GravityTactics|Whenever\s+We\s+Rise)\b/i.test(fullText) || fullText.includes('wwr-');
  const mentionsHoHo =
    /\b(?:HoHo|HoverboardHostile|Hoverboard|HH)\b/i.test(fullText) ||
    fullText.includes('hoho-') ||
    fullText.includes('hh-');

  if (mentionsGT && !mentionsHoHo) return 'GT';
  if (mentionsHoHo && !mentionsGT) return 'HoHo';
  return null;
}

function cleanBranch(b: string): string {
  return b.replace(/^refs\/heads\//, '').replace(/^origin\//, '').replace(/[`'",;:]+$/, '').trim();
}

const RESERVED_BRANCHES = new Set(['head', 'master', 'main', 'origin', 'fetch_head', 'upstream']);

function isValidBranch(b: string): boolean {
  const c = cleanBranch(b).toLowerCase();
  return c.length > 0 && !RESERVED_BRANCHES.has(c);
}

/** The first full sha the text names that is a commit in `repo`, or null when none is. */
function headNamedIn(repo: string, text: string, gitCmd = defaultGit): string | null {
  for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/gi)) {
    const sha = resolveCommit(repo, m[0], gitCmd);
    if (sha) return sha;
  }
  return null;
}

/** The names a worker's own branches start with (<name>/...): its roster name and its id without the -suffix. */
function workerBranchPrefixes(sender: string, roster: readonly RosterEntry[] | undefined): string[] {
  const self = roster?.find((a) => a.id === sender);
  return [...new Set([self?.name, senderWorkerName(sender)]
    .filter((n): n is string => !!n)
    .map((n) => n.toLowerCase()))];
}

/**
 * The branch a worker's done merges (every project, close or handoff), from typed fields only, first existing match of: the
 * card's branch, the branch the harness recorded when a done resolved it (`resolvedBranch`), the assignee's own
 * `<worker>/<card id>` branch, then the card's testsReady branch (a tests-first implementer commits on it). Report prose
 * never names it, so a branch or a hash in the done text cannot become the source (card task-20261205151957-1908).
 */
export function typedMergeBranch(
  repo: string,
  card: { id?: unknown; branch?: unknown; resolvedBranch?: unknown; testsReady?: unknown; approveAction?: unknown; reviewPassed?: unknown } | null,
  sender: string,
  roster: readonly RosterEntry[] | undefined,
  gitCmd = defaultGit,
  target?: string
): string | null {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  const passed = isRaw(card?.reviewPassed) ? card.reviewPassed : null;
  const approve = isRaw(card?.approveAction) ? card.approveAction : null;
  const named = (b: unknown): string[] => (typeof b === 'string' && isValidBranch(b) ? [cleanBranch(b)] : []);
  const cardId = typeof card?.id === 'string' ? card.id : '';
  const workerNames = workerBranchPrefixes(sender, roster);
  const conventional = cardId ? workerNames.map((n) => `${n}/${cardId}`) : [];
  // A reassigned card keeps the former assignee's branch in its fields; one naming another roster worker is stale (4940).
  const others = new Set((roster ?? []).filter((a) => a.id !== sender).flatMap((a) => [a.name, senderWorkerName(a.id)])
    .filter((n): n is string => !!n).map((n) => n.toLowerCase()).filter((n) => !workerNames.includes(n)));
  // Stale whether or not the sender's own branch exists: a former assignee's branch alone resolves nothing (lor9jd).
  const stale = (b: string) => others.has(b.split('/')[0].toLowerCase());
  const declared = [...named(card?.branch), ...named(card?.resolvedBranch), ...named(approve?.branch)].filter((b) => !stale(b));
  // A recorded merge already on the target means the card's work landed. A declared branch that still holds unmerged
  // work is merged; otherwise the close reports an integrated branch (worktree and head, no gate). The worker's convention
  // branch is never picked as unmerged work then, since it may be a superseded round (card 1962).
  if (target && card && recordedMergeOnTarget(card as Record<string, unknown>, repo, target, gitCmd)) {
    const exists = (b: string) => branchExists(repo, b, '', gitCmd);
    const unmerged = [...declared, ...named(ready?.branch)].find((b) => exists(b) && !branchIntegratedIn(repo, b, target, gitCmd));
    if (unmerged) return unmerged;
    return [...declared, ...conventional].find((b) => exists(b) && branchIntegratedIn(repo, b, target, gitCmd)) ?? null;
  }
  // A tests-first implementer that does not follow the worker convention commits on the card's testsReady branch.
  // The branch the reviewer accepted outranks the worker's convention branch, which can be an older round's.
  const own = [...declared, ...named(passed?.branch).filter((b) => !stale(b)), ...conventional, ...named(ready?.branch)].find((b) => branchExists(repo, b, '', gitCmd));
  if (own) return own;
  // A card that moved between workers can have no typed branch field and no branch of the sender's. Another roster
  // worker's <name>/<card id> branch, checked with git, is then the card's branch when it is the only one (card 1212).
  const former = cardId ? [...others].map((n) => `${n}/${cardId}`).filter((b) => branchExists(repo, b, '', gitCmd)) : [];
  return former.length === 1 ? former[0] : null;
}

/** The branch names a card declares in typed fields: its branch and its testsReady branch. Prose never adds to these. */
export function typedCardBranches(card: { branch?: unknown; testsReady?: unknown } | null | undefined): string[] {
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  return [card?.branch, ready?.branch]
    .filter((b): b is string => typeof b === 'string' && isValidBranch(b))
    .map(cleanBranch);
}

/** Full sha of `rev` in `repo`, or null when it names no commit there. */
function resolveCommit(repo: string, rev: string, gitCmd = defaultGit): string | null {
  const r = gitCmd(repo, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Parses dirty paths from `git status --porcelain`. */
export function parseDirtyPaths(porcelainOutput: string): Set<string> {
  const paths = new Set<string>();
  const lines = porcelainOutput.split('\n').filter(Boolean);
  for (const line of lines) {
    if (line.length < 3) continue;
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) {
      const parts = p.split(' -> ');
      for (const part of parts) {
        let clean = part.trim();
        if (clean.startsWith('"') && clean.endsWith('"')) {
          clean = clean.slice(1, -1);
        }
        if (clean) paths.add(clean);
      }
      continue;
    }
    if (p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1);
    }
    if (p) paths.add(p);
  }
  return paths;
}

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

/** Finds worktree path for branch if known in `git worktree list --porcelain`, or falls back to `.`. */
export function findWorktree(repo: string, branch: string, text?: string, gitCmd = defaultGit): string {
  const res = gitCmd(repo, ['worktree', 'list', '--porcelain']);
  if (res.status === 0) {
    const blocks = res.stdout.split(/\n\n+/);
    for (const block of blocks) {
      const pathMatch = /^worktree (.+)$/m.exec(block);
      const branchMatch = /^branch refs\/heads\/(.+)$/m.exec(block);
      if (pathMatch && branchMatch && branchMatch[1] === branch) {
        return pathMatch[1];
      }
    }
  }

  if (text) {
    const wtMatch = /(?:^|[\s`'"(=:])(\/[^\s`'"()<>|,;*]+(?:worktree|[\w.-]+))/i.exec(text);
    if (wtMatch) {
      const candidate = wtMatch[1];
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {
        /* ignore */
      }
    }
  }

  return '.';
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

/** Why `target` cannot take a merge in `repo`, or null when it is a local branch there. */
function missingTarget(repo: string, target: string, gitCmd = defaultGit): string | null {
  return resolveCommit(repo, `refs/heads/${target}`, gitCmd) ? null : `target branch ${target} does not exist in ${repo}`;
}

function canonicalPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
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
    gitCmd(repo, ['worktree', 'remove', '--force', tree]);
    rmSync(scratch, { recursive: true, force: true });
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
    return 'rebaseFailure' in moved ? moved : { repo, base, candidate: moved.candidate };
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
  return { repo, base, candidate: rebased };
}

/** The worktree's HEAD sha when it holds commits `target` lacks, else null. */
function worktreeAheadOf(repo: string, worktree: string, target: string, gitCmd = defaultGit): string | null {
  if (!worktree || worktree === '.') return null;
  const head = resolveCommit(worktree, 'HEAD', gitCmd);
  if (!head) return null;
  if (runThroughWorktreeRace(() => gitCmd(repo, ['fetch', worktree, head])).status !== 0) return null;
  return gitCmd(repo, ['merge-base', '--is-ancestor', head, target]).status === 0 ? null : head;
}

/** True when every commit the fetched tip holds beyond `target` has a patch-id twin on it. */
function allPatchesOn(repo: string, target: string, tip: string, gitCmd = defaultGit): boolean {
  const res = gitCmd(repo, ['cherry', target, tip]);
  if (res.status !== 0) return false;
  const lines = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('-'));
}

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
  campSuite?: CampSuiteEvidence;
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
  if (absent) return { ok: false, skipped: true, repo, branch, target, reason: absent, cardId: opts.cardId };
  const refuse = (reason: string): HarnessFfMergeOutcome => ({ ok: false, refused: true, repo, branch, target, reason, cardId: opts.cardId });
  // A report naming the target's own tip never makes the target the source. A worker's done that names a head already on
  // the target is a late report (skipped); a close never skips on it, so the close is refused.
  if (branch === target) {
    const named = headNamedIn(repo, opts.text, gitCmd);
    if (!opts.closing && named && gitCmd(repo, ['merge-base', '--is-ancestor', named, target]).status === 0) {
      return { ok: false, skipped: true, repo, branch, target, reason: `${named.slice(0, 8)} named in the report is already on ${target}`, cardId: opts.cardId, alreadyMerged: true };
    }
    return refuse(`${branch} is the target branch of ${repo}, so there is nothing to merge it into: name the worker branch`);
  }
  const checkout = checkoutOf(repo, target, gitCmd);
  if (checkout && !checkout.main) {
    return refuse(`${target} is checked out in worktree ${checkout.path}, so moving its ref would leave that tree stale: merge by hand`);
  }
  const worktree = opts.worktree || findWorktree(repo, branch, opts.text, gitCmd);

  // Gate 1: Fetch first
  const fetchRes = runThroughWorktreeRace(() => gitCmd(repo, ['fetch', worktree, branch]));
  if (fetchRes.status !== 0) {
    return {
      ok: false,
      repo,
      branch,
      target,
      gate: 1,
      cause: 'fetch',
      reason: `git fetch failed: ${(fetchRes.stderr || fetchRes.stdout).trim()}`,
      cardId: opts.cardId
    };
  }

  // FETCH_HEAD is rewritten by every fetch in this repo (other cards, gate suites): pin the tip we just fetched to its sha
  // before anything else runs, so a concurrent fetch can never empty or repoint the revision the checks below use.
  let tip = resolveCommit(repo, 'FETCH_HEAD', gitCmd);
  if (!tip) {
    const probe = gitCmd(repo, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
    return { ok: false, repo, branch, target, gate: 1, cause: 'fetch', reason: `git fetch of ${branch} left no usable FETCH_HEAD in ${repo} (git rev-parse exit ${probe.status}): ${(probe.stderr || probe.stdout).trim() || 'no output'}`, cardId: opts.cardId };
  }
  // A re-sent or late report for work already on the target: nothing to merge or redo.
  if (gitCmd(repo, ['merge-base', '--is-ancestor', tip, target]).status === 0) {
    const integrated = `${branch} is already integrated into ${target}`;
    const ahead = worktreeAheadOf(repo, worktree, target, gitCmd);
    // The review approved exactly the worktree's head and it builds on the branch tip (a detached or lagging
    // branch ref): that head is the work to merge, so the stale ref does not make it "integrated".
    const reviewedAhead = Boolean(ahead && opts.expectedHead && ahead === opts.expectedHead);
    if (ahead && !reviewedAhead) {
      return {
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
      return { ok: false, skipped: true, repo, branch, target, reason: integrated, cardId: opts.cardId, alreadyMerged: true, worktree, head };
    }
    // The reviewed worktree head (fetched by worktreeAheadOf) is the work to merge from here on.
    tip = ahead as string;
  }
  if (opts.closing && allPatchesOn(repo, target, tip, gitCmd)) {
    return { ok: false, skipped: true, repo, branch, target, reason: `every commit of ${branch} is already on ${target} by patch-id`, cardId: opts.cardId, alreadyMerged: true };
  }

  // Lime's rule: no AI co-author trailer in any repo. The worker amends its commit; the harness does not rewrite it.
  const listed = listAiTrailerCommits(repo, `${target}..${tip}`, gitCmd);
  if ('error' in listed) {
    const diverged = gitCmd(repo, ['merge-base', '--is-ancestor', target, tip]).status === 0 ? '' : `; ${branch} also does not fast-forward onto ${target}`;
    return refuse(`could not list ${branch} commits to check for AI co-author trailers (${listed.error})${diverged}: re-send after fixing git log in ${repo}`);
  }
  const aiHits = listed.hits;
  if (aiHits.length) {
    const named = aiHits.map((h) => `${h.sha.slice(0, 8)} (${h.trailers.join(' | ')})`).join('; ');
    return refuse(`${branch} has commit(s) with an AI co-author trailer, which Lime's rule forbids: ${named}. Amend the message to drop it and re-send`);
  }

  // Camp runs the suite itself for Camp and GT (card 3987); HoHo still uses the worker's test result line.
  const suiteGated = campRunsSuite(opts.kind);
  const testCheck = suiteGated ? undefined : extractVerbatimTestLine(opts.text);
  if (testCheck && !testCheck.ok) {
    return {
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
    if (evidence.targetHeld) return { ok: false, skipped: true, targetHeld: true, repo, branch, target, reason: evidence.rebaseFailure, cardId: opts.cardId };
    return { ok: false, repo, branch, target, gate: 1, cause: 'diverged', reason: evidence.rebaseFailure, cardId: opts.cardId, ...(fetchedTip ? { head: fetchedTip } : {}) };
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
    return { ok: false, repo, branch, target, pendingSuite: { repo, base, candidate, target, branch, worktree, ...suiteKind }, cardId: opts.cardId, requeue };
  }
  // Gate 1: Check fast-forward. Camp tests and merges the same commit pair.
  const ffRes = gitCmd(repo, ['merge-base', '--is-ancestor', base ?? target, candidate ?? tip]);
  if (ffRes.status !== 0 && (!suiteGated || !!opts.campSuite)) {
    return {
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
  const statusRes = gitCmd(repo, ['status', '--porcelain']);
  if (statusRes.status !== 0) {
    return {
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

  const dirtyPaths = parseDirtyPaths(statusRes.stdout);
  if (dirtyPaths.size > 0) {
    const logRes = gitCmd(repo, ['log', `${base ?? target}..${candidate ?? tip}`, '--name-only', '--format=']);
    if (logRes.status === 0) {
      const touched = logRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      const conflicts: string[] = [];
      for (const file of touched) {
        if (dirtyPaths.has(file)) {
          conflicts.push(file);
        } else {
          for (const d of dirtyPaths) {
            if (d.endsWith('/') && file.startsWith(d)) {
              conflicts.push(file);
              break;
            }
          }
        }
      }
      if (conflicts.length > 0) {
        return {
          ok: false,
          repo,
          branch,
          target,
          gate: 2,
          cause: 'dirty',
          reason: `incoming commits touch dirty files in main tree: ${conflicts.slice(0, 10).join(', ')}`,
          cardId: opts.cardId
        };
      }
    }
  }

  let testLine = testCheck?.line || '';
  if (suiteGated) {
    const declined = (reason: string, failing: readonly string[] = [], redOnTarget: readonly string[] = []): HarnessFfMergeOutcome => ({
      ok: false, repo, branch, target, gate: 3, cause: 'camp-suite', reason, cardId: opts.cardId, head: candidate ?? undefined, failing, ...(redOnTarget.length ? { redOnTarget } : {})
    });
    if (!base || !candidate) return declined('Could not resolve the commits for the full Camp suite.');
    if (!evidence) return { ok: false, repo, branch, target, pendingSuite: { repo, base, candidate, target, branch, worktree, ...suiteKind }, cardId: opts.cardId };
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
  if (opts.expectedHead && resolveCommit(repo, incoming, gitCmd) !== opts.expectedHead) {
    return refuse(`${branch} moved after the merge review (reviewed ${opts.expectedHead.slice(0, 8)}): not merged`);
  }
  if (opts.dryRun) {
    const head = resolveCommit(repo, incoming, gitCmd) ?? incoming;
    return { ok: true, repo, branch, target, head, testLine, cardId: opts.cardId, worktree: opts.worktree };
  }
  const oldTip = resolveCommit(repo, `refs/heads/${target}`, gitCmd) ?? undefined;
  // Card 784: the merge tool moves the same checkout; one writer at a time. A lock held past its wait reads as a failed merge.
  const lockedMerge = withRepoMergeLock(repo, `gate: ${branch} -> ${target}`, () => checkout
    ? gitCmd(repo, ['merge', '--ff-only', incoming])
    : gitCmd(repo, ['update-ref', `refs/heads/${target}`, incoming, before]));
  const mergeRes = lockedMerge.ok ? lockedMerge.value : { status: 1, stdout: '', stderr: lockedMerge.error };
  if (mergeRes.status !== 0) {
    return {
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
    ok: true,
    repo,
    branch,
    head,
    target,
    testLine,
    cardId: opts.cardId,
    onTarget: true,
    ...(land ? { land } : {}),
    ...(oldTip ? { before: oldTip } : {}),
    ...(worktree !== '.' ? { worktree } : {})
  };
}

/** Tip of `branch` in `repo`, or in its worktree when that is a separate clone. */
function branchTip(repo: string, branch: string, text: string, gitCmd = defaultGit): string | null {
  const ref = `refs/heads/${branch}`;
  const inRepo = resolveCommit(repo, ref, gitCmd);
  if (inRepo) return inRepo;
  const wt = findWorktree(repo, branch, text, gitCmd);
  return wt !== '.' ? resolveCommit(wt, ref, gitCmd) : null;
}

function branchExists(repo: string, branch: string, text: string, gitCmd = defaultGit): boolean {
  return branchTip(repo, branch, text, gitCmd) !== null;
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

/** A done report or card note that declares a review still pending ("Snivy gate requested", "awaiting Lime"). */
export const PENDING_GATE_RE =
  /(?:snivy|taste)\s+(?:gate|review)\s+(?:is\s+)?(?:requested|pending|open|awaiting)|(?:gate|review)\s+(?:is\s+)?(?:requested|pending)\b|awaiting\s+(?:lime|snivy)\b|lime\s+(?:review\s+)?ask\s+(?:after|pending|next)|pending\s+(?:lime|snivy)\b/i;

const NOTE_STAMP = '(?:\\d{4}-\\d\\d-\\d\\d[ T]\\d\\d:\\d\\d(?::\\d\\d)?(?:\\s*[A-Z]{2,4})?\\s+)?';
const SEND_BACK_NOTE_RE = new RegExp(`^${NOTE_STAMP}rework from `, 'i');
const NON_WORKER_NOTE_RE = new RegExp(`^${NOTE_STAMP}(?:rework from|lime asked|human answered|harness|boss)\\b`, 'i');

const NOTE_START_RE = new RegExp(`^${NOTE_STAMP}(?:rework from|lime asked|human answered|harness|boss)\\b|^\\d{4}-\\d\\d-\\d\\d[ T]\\d\\d:\\d\\d`, 'i');
const GATE_LINE_RE = new RegExp(`^(?:${PENDING_GATE_RE.source})`, 'i');

/** Notes kept as one \n-joined string: a new entry starts at a stamped or known-prefix line, or at a line that opens with a
 *  gate declaration; other lines continue the entry above (a harness note quoting a finding keeps its quote). */
function splitNoteString(s: string): string[] {
  const out: string[] = [];
  for (const line of s.split('\n')) {
    if (!out.length || NOTE_START_RE.test(line.trim()) || GATE_LINE_RE.test(line.trim())) out.push(line);
    else out[out.length - 1] += '\n' + line;
  }
  return out;
}

/** The card notes a worker wrote since the last send-back: harness, reviewer and Boss lines and anything before the last
 *  "rework from" line (which quotes review findings) never declare the worker's own pending gate. */
export function workerNotesSinceSendBack(notes: unknown): string {
  const raw = Array.isArray(notes) ? notes : typeof notes === 'string' ? splitNoteString(notes) : [];
  // Classify whole entries: a multi-line harness or Boss note quotes findings on its continuation lines too.
  const entries = raw.filter((n): n is string => typeof n === 'string').map((n) => n.trim());
  const last = entries.map((e) => SEND_BACK_NOTE_RE.test(e)).lastIndexOf(true);
  return entries.slice(last + 1).filter((e) => !NON_WORKER_NOTE_RE.test(e)).join('\n');
}

/** Why a done must not auto-merge before a review, or null. */
export function reviewGateReason(card: Record<string, unknown>, text: string, config?: { localOnlyAgents?: unknown }, sender?: string): string | null {
  const localOnlyAgents = typeof config?.localOnlyAgents === 'function' ? config.localOnlyAgents() : config?.localOnlyAgents;
  if (Array.isArray(localOnlyAgents) && ((typeof card.assignee === 'string' && localOnlyAgents.includes(card.assignee)) || (sender && localOnlyAgents.includes(sender)))) return APPROVAL_PENDING;
  if (needsLimeApproval(card)) return APPROVAL_PENDING;
  if (declaresNetHigher(card)) return APPROVAL_PENDING;
  if (card.project === 'PokeCamp' && card.merge !== false) {
    const missing = tokensError(card.tokens);
    if (missing) return `a PokeCamp done needs the typed tokens field on the card (task-patch tokens before the done): ${missing}`;
  }
  if (isArtWorkKind(card.kind)) return `the card is an art kind (${card.kind}) and needs review before merge`;
  if (PENDING_GATE_RE.test(text) || PENDING_GATE_RE.test(workerNotesSinceSendBack(card.notes))) return 'the done report or card notes declare a pending review gate';
  return null;
}

/** The rendered character delta of prompt and tool-description text on `branch` against its merge base with `target`
 *  (card 2200): what the models receive, rendered at both commits. Undefined when either commit cannot render. */
export function promptTextDelta(repo: string, target: string, branch: string, gitCmd = defaultGit): number | undefined {
  const base = gitCmd(repo, ['merge-base', target, `refs/heads/${branch}`]);
  if (base.status !== 0 || !base.stdout.trim()) return undefined;
  return promptTextRangeDelta(repo, base.stdout.trim(), `refs/heads/${branch}`, gitCmd);
}

/** The rendered prompt and tool-description character delta from `base` to `head` (two revs); undefined when either cannot render. */
export function promptTextRangeDelta(repo: string, base: string, head: string, gitCmd = defaultGit): number | undefined {
  const tip = gitCmd(repo, ['rev-parse', '--verify', `${head}^{commit}`]);
  if (tip.status !== 0 || !tip.stdout.trim()) return undefined;
  const was = renderedPromptChars(repo, base, gitCmd);
  if (was === undefined) return undefined;
  const now = renderedPromptChars(repo, tip.stdout.trim(), gitCmd);
  return now === undefined ? undefined : now - was;
}

/** True when the merge base renders Camp's prompts but `branch`'s tip does not: the head broke the prompt templates, so no delta can be priced (card loei0a). */
export function headBreaksPromptRender(repo: string, target: string, branch: string, gitCmd = defaultGit): boolean {
  const base = gitCmd(repo, ['merge-base', target, `refs/heads/${branch}`]);
  const tip = gitCmd(repo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  if (base.status !== 0 || tip.status !== 0 || !base.stdout.trim() || !tip.stdout.trim()) return false;
  return renderedPromptChars(repo, base.stdout.trim(), gitCmd) !== undefined && renderedPromptChars(repo, tip.stdout.trim(), gitCmd) === undefined;
}

/** Source files whose change alters Camp's wakes, mail or nudges: the harness cannot price these from the diff, so the worker
 *  names payer and reason. The keyword may sit anywhere in a src path (a src/main/wake/ folder counts). */
export const WAKE_CODE_PATH = /(^|\/)src\/[^\n]*(wake|nudge|mail|inbox)[^\n]*\.tsx?$/i;

/** Functions that start or resume a session, send mail or send a nudge. A diff that adds or removes a line calling one of
 *  them changes Camp's wakes whatever file it sits in (hive.ts, index.ts, poolAssignment.ts), so the harness cannot price it.
 *  A test fails when a name here no longer exists in src, so a rename cannot silently empty the list. */
export const WAKE_CALL_NAMES: readonly string[] = [
  'startFresh',
  'startFreshIfFree',
  'spawnAgentCore',
  'spawnAgentProcess',
  'deliver',
  'deliverTaskRefusalMail',
  'deliverHire',
  'nudgeWorker',
  'sendTodoNudge',
  'runWorkerWakeBeat'
];

const WAKE_CALL = new RegExp(`\\b(?:${WAKE_CALL_NAMES.join('|')})\\s*\\(`);

/** Drops the comment text a single line shows: closed block comments, a trailing // comment, and an unclosed block
 *  comment's tail, all only outside quotes (// inside a string literal is text). A line that starts with * is kept (it may be code, and a JSDoc line naming a call only costs the worker
 *  a payer and reason), and a block comment's inner lines are not tracked. */
function stripLineComments(code: string): string {
  let out = '';
  let quote = '';
  let ambiguous = false; // a lone / or an open [ before: this may be a regex literal, where // or /* is not a comment
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < code.length) out += code[++i];
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
    } else if (ambiguous && c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      out += c; // fail safe: keep the text so a wake call after a regex-looking // or /* still counts
    } else if (c === '/' && code[i + 1] === '/') {
      break;
    } else if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 1;
    } else {
      if (c === '[' || c === '/') ambiguous = true;
      out += c;
    }
  }
  return out;
}

/** True when an added or removed non-comment source line in `diff` (git diff output, any prefixes) calls a function in
 *  WAKE_CALL_NAMES. Each file's header runs from its `diff --git` line to its first hunk, so a content line whose text
 *  starts with ++ or -- is still content. */
export function diffTouchesWakeCalls(diff: string): boolean {
  let inHunk = false;
  return diff.split('\n').some((line) => {
    if (line.startsWith('diff --git ')) { inHunk = false; return false; }
    if (line.startsWith('@@')) { inHunk = true; return false; }
    if (!inHunk || (line[0] !== '+' && line[0] !== '-')) return false;
    return WAKE_CALL.test(stripLineComments(line.slice(1)));
  });
}

/** True when the branch's diff from `base` changes wake, mail or nudge code (by path or by a call line), or cannot be read:
 *  the harness cannot price such a diff, so it never renders it. */
function diffChangesWakeCode(repo: string, base: string, head: string, gitCmd: typeof defaultGit): boolean {
  const names = gitCmd(repo, ['diff', '--name-only', base, head]);
  if (names.status !== 0) return true;
  if (names.stdout.split('\n').some((p) => WAKE_CODE_PATH.test(p.trim()))) return true;
  const body = gitCmd(repo, ['diff', '--no-prefix', '-U0', base, head, '--', 'src']);
  return body.status !== 0 || diffTouchesWakeCalls(body.stdout);
}

/** True when `branch` adds nothing Lime has not seen past the head her approval was last measured at: the head the merge
 *  review sent back (findingFixFrom), else the approved head. Nothing past it may grow prompt or tool-description text or
 *  change wake, mail or nudge code; what the approved head itself added she already saw. A rebased base is compared by its
 *  own delta against the target, so target changes do not count. Anything that cannot be read is not nothing. */
export function addsNothingPastApproval(repo: string, target: string, branch: string, approval: unknown, gitCmd = defaultGit): boolean {
  const a = approval && typeof approval === 'object' ? approval as { head?: unknown; findingFixFrom?: unknown } : {};
  const from = typeof a.findingFixFrom === 'string' && a.findingFixFrom ? a.findingFixFrom : typeof a.head === 'string' ? a.head : '';
  if (!from) return false;
  const one = (args: string[]): string => { const r = gitCmd(repo, args); return r.status === 0 ? r.stdout.trim() : ''; };
  const base = one(['rev-parse', '--verify', '-q', `${from}^{commit}`]);
  const tip = one(['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
  if (!base || !tip) return false;
  const onTop = gitCmd(repo, ['merge-base', '--is-ancestor', base, tip]).status === 0;
  const chars = (sha: string): number | undefined => (sha ? renderedPromptChars(repo, sha, gitCmd) : undefined);
  let growth: number | undefined;
  if (onTop) {
    const was = chars(base);
    const now = was === undefined ? undefined : chars(tip);
    growth = now === undefined || was === undefined ? undefined : now - was;
  } else {
    const nowBase = chars(one(['merge-base', target, tip]));
    const now = nowBase === undefined ? undefined : chars(tip);
    const wasBase = now === undefined ? undefined : chars(one(['merge-base', target, base]));
    const was = wasBase === undefined ? undefined : chars(base);
    growth = [nowBase, now, wasBase, was].some((n) => n === undefined) ? undefined : (now! - nowBase!) - (was! - wasBase!);
  }
  if (growth === undefined || growth > 0) return false;
  const wakeFrom = onTop ? base : one(['merge-base', base, tip]);
  return !!wakeFrom && !diffChangesWakeCode(repo, wakeFrom, branch, gitCmd);
}

/** True when the diff from `base` to `branch` touches a path the render reads (RENDER_PATHS: src of any type, resources, tsconfig),
 *  or cannot be read. A head that cannot render AND changes these may have broken the render itself, so its prompt growth is unmeasured. */
export function diffChangesRenderInputs(repo: string, base: string, branch: string, gitCmd = defaultGit): boolean {
  // --no-renames: a move out of src lists the deleted src path too, not only the new one.
  const names = gitCmd(repo, ['diff', '--name-only', '--no-renames', base, `refs/heads/${branch}`]);
  if (names.status !== 0) return true;
  return names.stdout.split('\n').map((p) => p.trim()).filter(Boolean)
    .some((p) => RENDER_PATHS.some((r) => p === r || p.startsWith(`${r}/`)));
}

/** True when `branch` cannot be priced because its render failed (measured undefined) while its merge base renders, through a
 *  change to what the render reads (any file under src or resources, package.json, tsconfig). A base that cannot render either
 *  is a repo or environment problem, not a hold. */
export function renderBrokenByBranch(repo: string, target: string, branch: string, measured: number | undefined, gitCmd = defaultGit): boolean {
  if (measured !== undefined) return false;
  const base = gitCmd(repo, ['merge-base', target, `refs/heads/${branch}`]);
  if (base.status !== 0 || !base.stdout.trim()) return false;
  if (renderedPromptChars(repo, base.stdout.trim(), gitCmd) === undefined) return false;
  return diffChangesRenderInputs(repo, base.stdout.trim(), branch, gitCmd);
}

/** The Token cost the harness derives from `branch`'s diff against `target`: net from the measured prompt and tool-description
 *  delta, or undefined when the diff changes wake, mail or nudge code, by file name or by a line calling a session start, mail or nudge function (the worker supplies payer and reason then). */
export function deriveDiffTokens(repo: string, target: string, branch: string, gitCmd = defaultGit): TokensField | undefined {
  const base = gitCmd(repo, ['merge-base', target, `refs/heads/${branch}`]);
  if (base.status !== 0 || !base.stdout.trim()) return undefined;
  return deriveRangeTokens(repo, base.stdout.trim(), `refs/heads/${branch}`, gitCmd);
}

/** The derived Token cost of the diff from `base` to `head` (two revs, e.g. a merge's target tip before and after), or
 *  undefined when that diff changes wake, mail or nudge code or cannot render. */
export function deriveRangeTokens(repo: string, base: string, head: string, gitCmd = defaultGit): TokensField | undefined {
  if (diffChangesWakeCode(repo, base, head, gitCmd)) return undefined;
  const delta = promptTextRangeDelta(repo, base, head, gitCmd);
  if (delta === undefined) return undefined;
  const net = delta > 0 ? 'higher' : delta < 0 ? 'lower' : 'same';
  const chars = (n: number): string => `${Math.abs(n)} characters of prompt or tool-description text`;
  return {
    net,
    adds: delta > 0 ? `+${chars(delta)}` : 'no model turns, wakes, mails, nudges or prompt text',
    removes: delta < 0 ? `-${chars(delta)}` : 'nothing',
    payer: 'worker',
    reason: `${DERIVED_REASON}: prompt and tool-description text ${delta > 0 ? '+' : delta < 0 ? '-' : '\u00b1'}${Math.abs(delta)} characters, no wake, mail or nudge code changed`
  };
}

/** Reason text a harness-derived TokensField carries. */
const DERIVED_REASON = 'derived by the harness from the merge diff';

/** True when the card's tokens were derived by the harness rather than written by the worker. */
export function harnessDerivedTokens(tokens: unknown): boolean {
  return isRaw(tokens) && typeof tokens.reason === 'string' && tokens.reason.startsWith(DERIVED_REASON);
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
  const branch = typedMergeBranch(repo, card, sender, roster, gitCmd, target);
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
  const base = t.gitCmd(t.repo, ['merge-base', t.target, `refs/heads/${t.branch}`]);
  const tip = t.gitCmd(t.repo, ['rev-parse', '--verify', `refs/heads/${t.branch}^{commit}`]);
  if (base.status !== 0 || tip.status !== 0) return undefined;
  if (diffChangesWakeCode(t.repo, base.stdout.trim(), `refs/heads/${t.branch}`, t.gitCmd)) return undefined;
  const shas = [base.stdout.trim(), tip.stdout.trim()].filter((x) => x && peekRenderedPromptChars(x) === 'unknown');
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

/** True when `branch` is an ancestor of `target` in `repo`: nothing is left to merge, so nothing is left to approve. */
function branchIntegratedIn(repo: string, branch: string, target: string, gitCmd: typeof defaultGit): boolean {
  if (!repo || !existsSync(repo)) return false;
  try { return gitCmd(repo, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, target]).status === 0; } catch { return false; }
}

/** Shortest sha prefix that counts as a recorded merge; a shorter or empty one could match any tip. */
const MIN_RECORDED_SHA_LENGTH = 7;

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

/** `git patch-id --stable` of one commit's diff, or null for a commit with no single patch (a merge, or an empty diff). */
function patchIdOf(repo: string, rev: string, gitCmd: typeof defaultGit): string | null {
  const diff = gitCmd(repo, ['show', '--format=', rev]);
  if (diff.status !== 0 || !diff.stdout.trim()) return null;
  const id = gitCmd(repo, ['patch-id', '--stable'], diff.stdout);
  return id.status === 0 ? (id.stdout.trim().split(/\s+/)[0] || null) : null;
}

/** The full sha of a merge recorded on the card (card.merges) for this repo and target that is reachable from `target`, or null.
 *  A link recorded for another repo or another target is not this close's merge, even when its sha is on `target`.
 *  With `handoffHead` (card 2049) a link counts only when its commit has the handoff's patch id: an unrelated earlier
 *  merge on the target is not the landing of this handoff. */
function recordedMergeOnTarget(card: Record<string, unknown> | null, repo: string, target: string, gitCmd: typeof defaultGit, handoffHead: string | null = null): string | null {
  if (!card || !repo || !existsSync(repo) || hasOpenHumanQA(card)) return null;
  const headPatch = handoffHead ? patchIdOf(repo, handoffHead, gitCmd) : null;
  if (handoffHead && !headPatch) return null;
  for (const link of mergesOf(card)) {
    if (link.target !== target || canonicalPath(link.repo) !== canonicalPath(repo)) continue;
    if (!new RegExp(`^[0-9a-f]{${MIN_RECORDED_SHA_LENGTH},}$`, 'i').test(link.sha)) continue;
    const full = resolveCommit(repo, link.sha, gitCmd);
    if (!full || gitCmd(repo, ['merge-base', '--is-ancestor', full, target]).status !== 0) continue;
    if (!handoffHead || patchIdOf(repo, full, gitCmd) === headPatch) return full;
  }
  return null;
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

/** The ORDERED `git patch-id --verbatim` list of the commits in `target..tip` (a merge counts by its first-parent diff; empty diffs skipped), or
 *  undefined for an empty range, an unresolved target or tip, or any git failure. Never throws. */
function orderedPatchIds(repo: string, tip: string, target: string, gitCmd: typeof defaultGit): string[] | undefined {
  try {
    if (!repo || !target || !tip || !resolveCommit(repo, target, gitCmd) || !resolveCommit(repo, tip, gitCmd)) return undefined;
    const revs = gitCmd(repo, ['rev-list', '--reverse', `${target}..${tip}`]);
    if (revs.status !== 0) return undefined;
    const ids: string[] = [];
    for (const rev of revs.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      // A merge commit's content is its diff against its first parent (an evil merge or a changed resolution changes the key).
      // --binary hashes binary content, and --verbatim keeps whitespace: a whitespace-only or binary change is a new patch.
      const diff = gitCmd(repo, ['show', '--format=', '-m', '--first-parent', '--binary', rev]);
      if (diff.status !== 0) return undefined;
      if (!diff.stdout.trim()) continue;
      const id = gitCmd(repo, ['patch-id', '--verbatim'], diff.stdout);
      const first = id.status === 0 ? id.stdout.trim().split(/\s+/)[0] : '';
      if (!first) return undefined;
      ids.push(first);
    }
    return ids.length ? ids : undefined;
  } catch {
    return undefined;
  }
}

/** Identity of a branch's patch set past its target: sha1 of the ordered patch-id list. A rebase onto a moved target keeps
 *  it; a changed, added, dropped or reordered commit changes it. Undefined when it cannot be known. Never throws. */
export function patchKeyOf(repo: string, tip: string, target: string, gitCmd: typeof defaultGit = defaultGit): string | undefined {
  const ids = orderedPatchIds(repo, tip, target, gitCmd);
  return ids ? createHash('sha1').update(ids.join('\n')).digest('hex') : undefined;
}

/** True when the card's reviewPassed names this branch tip: the Boss reviewed exactly this head, or (card 5585) the
 *  tip carries the same ordered patches past the target as the accepted head did (a rebase), unless that head was declined. */
function reviewPassedAt(card: Record<string, unknown> | null, tip: string, branch: string, gitCmd: typeof defaultGit, repo: string): boolean {
  const rp = card?.reviewPassed;
  if (!isRaw(rp) || typeof rp.head !== 'string') return false;
  if (typeof rp.branch === 'string' && rp.branch !== branch) return false;
  const head = resolveCommit(repo, rp.head, gitCmd);
  if (head && head === tip) return true;
  if (typeof rp.branch !== 'string' || typeof rp.target !== 'string' || !head) return false;
  const decline = card?.replayDecline;
  if (isRaw(decline) && decline.head === rp.head) return false;
  const accepted = orderedPatchIds(repo, head, rp.target, gitCmd);
  const now = accepted && orderedPatchIds(repo, tip, rp.target, gitCmd);
  return !!accepted && !!now && accepted.length === now.length && accepted.every((id, i) => id === now[i]);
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

/** True when the card's latest answered visual decision (an ask with an embedded image) got anything but an approve:
 *  the work was sent back, so the reworked stills still owe Lime a look and a later approved ask releases the hold. */
function latestVisualAnswerNotApproved(card: Record<string, unknown>): boolean {
  if (!Array.isArray(card.humanQA)) return false;
  const answered = card.humanQA.filter((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as { q?: unknown }).q === 'string'
    && VISUAL_ASK_IMAGE.test((q as { q: string }).q) && typeof (q as { a?: unknown }).a === 'string' && !!(q as { a: string }).a.trim() && !(q as { dismissedAt?: unknown }).dismissedAt);
  const last = answered[answered.length - 1];
  return !!last && classifyApproveAnswer(last.a as string) !== 'approve';
}

const VISUAL_ASK_IMAGE = /!\[[^\]]*\]\([^)]+\)/;

/** Card 655: true only when Lime's latest answered image ask approved AND every commit in target..head has a committer date at or
 *  before his answer. Amend, squash, fixup and rebase rewrite the committer date, so any change after the answer drops the approval.
 *  Anything unknown (no answeredAt, git failure, empty range, bad date) is false. */
export function visualApprovalCovers(card: Record<string, unknown> | undefined, repo: string, target: string, head: string, gitCmd: typeof defaultGit = defaultGit): boolean {
  if (!card || !Array.isArray(card.humanQA)) return false;
  const answered = card.humanQA.filter((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as { q?: unknown }).q === 'string'
    && VISUAL_ASK_IMAGE.test((q as { q: string }).q) && typeof (q as { a?: unknown }).a === 'string' && !!(q as { a: string }).a.trim() && !(q as { dismissedAt?: unknown }).dismissedAt);
  const last = answered[answered.length - 1];
  if (!last || classifyApproveAnswer(last.a as string) !== 'approve') return false;
  const answeredMs = Date.parse(String(last.answeredAt ?? ''));
  if (!Number.isFinite(answeredMs)) return false;
  const log = gitCmd(repo, ['log', '--format=%cI', `${target}..${head}`]);
  if (log.status !== 0) return false;
  const dates = log.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  return dates.length > 0 && dates.every((d) => Date.parse(d) <= answeredMs);
}

export function needsLimeApproval(card: Record<string, unknown>): boolean {
  return hasOpenHumanQA(card) || card.approvalRequired === true || card.kind === 'visual-judgment' || latestVisualAnswerNotApproved(card)
    || cardSteps(card).some((step) => step.kind === 'visual-judgment');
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
  const kind = resolveRepoKind(card, doneMessageText(msg));
  const repo = kind ? (deps?.repos ?? {})[kind] || '' : '';
  if (!kind || !repo || !existsSync(repo)) return null;
  const gitCmd = deps?.git || defaultGit;
  const target = targetBranch(kind);
  if (!recordedMergeOnTarget(card, repo, target, gitCmd)) return null;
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
      return { ok: false, refused: true, repo: '', branch: '', target: '', cardId: other.id, reason: `the done names card ${other.id}, which is assigned to ${other.assignee}, not ${sender}: only the assignee's done merges it` };
    }
  }
  const useTasks = ff ? tasks.map((t) => ((t as { id?: unknown } | null)?.id === ff.card.id ? { ...ff.card, branch: ff.branch } : t)) : tasks;
  const out = handleHarnessFfMergeOn(sender, msg, useTasks, deps, roster, closing, campSuite, dryRun, expectedHead, wakeCardIds);
  // Card loaqco: a done held by the review gate or queued for the suite keeps the branch too, so the later close merges it.
  const keeps = !!out && (out.ok || 'pendingSuite' in out || ('skipped' in out && out.reviewGate === true));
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
  const replay = (msg as { replay?: unknown }).replay === true;
  // An accepted done replays against live projects.json (card 1240): a repo or base that changed since the review, or a
  // project that lost its repo, holds with nothing merged rather than merging the reviewed branch somewhere else.
  if (replay && rp && project && typeof rp.repo === 'string' && rp.repo) {
    const nowRepo = kind ? repos[kind] || '' : '';
    const nowTarget = kind ? targetBranch(kind, deps?.bases) : '';
    const was = typeof rp.target === 'string' ? rp.target : '';
    if (!nowRepo || canonicalPath(nowRepo) !== canonicalPath(rp.repo) || !nowTarget || (was && was !== nowTarget)) {
      return {
        ok: false, refused: true, configError: true, project: kind ? projectForKind(kind) : project, repo: nowRepo || rp.repo,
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
    return { ok: false, refused: true, configError: true, project: projectForKind(kind), repo, branch: typedCardBranches(card)[0] ?? '', target, reason: configProblem, cardId };
  }
  if (repo && !target) {
    return {
      ok: false, refused: true, configError: true, project: projectForKind(kind), repo, branch: typedCardBranches(card)[0] ?? '', target, cardId,
      reason: `the ${projectForKind(kind)} entry in ${PROJECTS_FILE} has no "base": add a "base" branch to it so its cards can merge`
    };
  }
  // The reviewed head is what merges (card 1240): a replay whose branch moved past it, or is gone, holds and names why.
  if (repo && replay && rp && typeof rp.branch === 'string' && typeof rp.head === 'string' && rp.head) {
    const now = resolveCommit(repo, `refs/heads/${rp.branch}`, gitCmd);
    const reviewed = resolveCommit(repo, rp.head, gitCmd);
    const landed = !!reviewed && gitCmd(repo, ['merge-base', '--is-ancestor', reviewed, `refs/heads/${target}`]).status === 0;
    if (!now && !landed) {
      return { ok: false, refused: true, repo, branch: rp.branch, target, cardId, reason: `${rp.branch} is gone since review (reviewed at ${rp.head.slice(0, 8)}), so nothing merged: restore the branch at the reviewed head and send a done` };
    }
    if (now && now !== reviewed && !reviewPassedAt(card, now, rp.branch, gitCmd, repo)) {
      const added = gitCmd(repo, ['log', '--format=%s', `${reviewed}..${now}`]);
      const subjects = added.status === 0 ? String(added.stdout).split('\n').map((s) => s.trim()).filter(Boolean) : [];
      return { ok: false, refused: true, repo, branch: rp.branch, target, cardId, movedSinceReview: { reviewed: rp.head, head: now, added: subjects }, reason: `${rp.branch} moved since review: ${rp.head.slice(0, 8)} -> ${now.slice(0, 8)}, so nothing merged: send a done at ${now.slice(0, 8)} so the reviewer sees what merges` };
    }
  }
  if (!repo) return null;
  // A done merges only a typed branch of its card (the card's branch, its resolved branch, the worker's own
  // <worker>/<card id> branch, or its testsReady branch), never a branch or a hash its prose names.
  const branch = typedMergeBranch(repo, card, sender, roster, gitCmd, closing ? target : undefined);
  if (!branch) {
    // A merge done by hand or by the merge tool is on the target already: a close has nothing left to merge (card 1962).
    const landed = closing ? recordedMergeOnTarget(card, repo, target, gitCmd) : null;
    if (landed) {
      return { ok: false, skipped: true, repo, branch: '', target, reason: `${cardId ?? 'the card'}'s recorded merge ${landed.slice(0, 9)} is already on ${target}`, cardId, alreadyMerged: true, head: landed };
    }
    const declared = typedCardBranches(card);
    // A non-close done whose branch is missing or was never typed is a handoff that cannot merge: refuse it back to
    // the worker with the reason, never drop it silently.
    if (!campClose && (declared.length > 0 || BRANCH_CLAIM.test(text))) {
      const reason = declared.length > 0
        ? `${declared.join(' or ')} ${declared.length > 1 ? 'do' : 'does'} not exist in ${repo}, so nothing can merge: name the branch your work is on or push it`
        : `card ${cardId ?? '?'} has no typed branch, so nothing can merge: set the card's branch field to the branch your work is on (or push it to ${sender}/${cardId ?? '<card id>'}) and send done again`;
      return { ok: false, refused: true, repo, branch: declared[0] ?? `${sender}/${cardId ?? ''}`, target, reason, cardId };
    }
    if (!campClose) return null; // No typed branch: the report is not a merge handoff
    return {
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
  const declared = campClose || declaredNames.includes(branch);

  const skip = (reason: string, flag: { alreadyMerged?: true; landedUnrecorded?: true; awaitsReview?: true } = {}): HarnessFfMergeOutcome => ({ ok: false, skipped: true, repo, branch, target, reason, cardId, ...flag });

  if (card?.merge === false) return skip(`card ${cardId} was closed as dropped (merge: false)`);
  if (card?.status === 'done') return skip(`card ${cardId} is already closed`);
  // The Boss's close attests its own merge link (mergesAppend on the close patch): a sha on the target means the work
  // landed by another route, so the close has nothing left to merge. An earlier link on the card does not count (card 2049),
  // and the link must hold this branch's commits: an unrelated sha on the target is not this card's landing.
  const attested = closing && Array.isArray(card?.closeAttestedMerges) ? card.closeAttestedMerges as unknown[] : [];
  const attestedLanded = attested.map((link) => recordedMergeOnTarget({ ...card, merges: [link] }, repo, target, gitCmd))
    .find((sha): sha is string => !!sha && attestedMergeCoversBranch(repo, branch, target, sha, gitCmd)) ?? null;
  if (attestedLanded) return { ...skip(`the close records merge ${attestedLanded.slice(0, 9)}, already on ${target}`, { alreadyMerged: true }), head: attestedLanded };
  // The done names its own branch: one of the worker's that is not the branch this merge picked means the merge would
  // land other work than the done reports, so it is refused naming both (card 2398).
  const prefixes = workerBranchPrefixes(sender, roster);
  const ownClaims = doneBranchClaims(msg).filter((c) => prefixes.some((p) => c.toLowerCase().startsWith(`${p}/`)));
  if (ownClaims.length > 0 && !ownClaims.some((c) => cleanBranch(c).toLowerCase() === branch.toLowerCase())) {
    return {
      ok: false, refused: true, repo, branch, target, cardId,
      reason: `the done names ${ownClaims.join(' and ')} as its branch, but card ${cardId ?? '?'} merges ${branch}; set the card's branch to the branch the work is on, or send the done for the card ${branch} belongs to`
    };
  }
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

  // The harness measures prompt text growth itself: a worker's net lower or same cannot hide a positive delta (card 1977).
  // It measures the exact head being merged, so a rebase or amend after the done is re-priced here (card 2200).
  const measure = card?.project === 'PokeCamp' && !netHigherApproved(card ?? {}) && !tokensHasApproval(card?.tokens);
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
  const rawGate = promptDelta > 0 || unmeasured ? APPROVAL_PENDING : reviewGateReason(liftHold ? withoutDerivedHold(card) : card, text, deps, sender);
  // Lime's recorded merge approval covers the head she approved and a rebase of it (same patch ids); an open question stays a hold (card 2157).
  // A later head is carried only while it adds nothing past the head the approval was measured at (findingFixFrom, else the approved head).
  const gate = rawGate === APPROVAL_PENDING && card && !hasOpenHumanQA(card) && limeApprovalCovers(card, repo, target, `refs/heads/${branch}`, branch, !measure || addsNothingPastApproval(repo, target, branch, card.limeApproval, gitCmd)) ? null : rawGate;
  // An approval hold has nothing left to approve once the branch is already on its target with a recorded merge.
  const onTarget = gate === APPROVAL_PENDING && integratedWithRecordedMerge(card ?? {}, repo, branch, target, gitCmd);
  if (gate && !onTarget && (!closing || gate === APPROVAL_PENDING)) {
    return { ...skip(gate), reviewGate: true, ...(promptDelta > 0 ? { promptDelta } : {}), ...(tokens ? { tokens } : {}) } as HarnessFfMergeOutcome;
  }

  // The card's own testsReady branch is the tests-first handoff the assignee implements on.
  const ready = isRaw(card?.testsReady) ? card.testsReady : null;
  const handedOff = ready?.branch === branch;
  const owner = branchOwner(branch, sender, roster);
  if (!declared && !handedOff && owner) return skip(`${branch} belongs to ${owner}, not to ${sender}`);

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
  if (card && !closing && !integratedWithRecordedMerge(card, repo, branch, target, gitCmd)
    && cardNeedsVisualVerdict(card, { repo, worktree: repo, branch, target, head: expectedHead }, gitCmd)) {
    const tip = resolveBranchTipSha(repo, branch, gitCmd);
    const pass = hasValidVisualPass(card, tip);
    if (!pass.ok && !missingTarget(repo, target, gitCmd)) {
      return { ...skip(noVisualVerdictInstruction(cardId ?? String(card.id ?? ''), tip, pass.reason)), reviewGate: true, visualVerdictMissing: true } as HarnessFfMergeOutcome;
    }
  }

  return evaluateAndExecuteFfMerge({
    repo,
    kind,
    branch,
    text,
    cardId,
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
