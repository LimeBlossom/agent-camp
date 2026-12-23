import { TESTS_READY_EVIDENCE_MAX_CHARS } from '../shared/closeFields';
import type { StaticRunResult } from './donePrecheckStatic';

/** Longest test output a refusal carries, newest end kept: the same cap a testsReady evidence has. */
export const DONE_PRECHECK_OUTPUT_MAX_CHARS = TESTS_READY_EVIDENCE_MAX_CHARS;

/** How long the changed test files may run in the rebased tree; a run that outlives it is inconclusive, not red. */
export const DONE_PRECHECK_TEST_TIMEOUT_MS = 240 * 1000;

/** How long one git step (worktree add, rebase, merge-base) may take before the precheck gives up and lets the done through. */
export const DONE_PRECHECK_GIT_TIMEOUT_MS = 60 * 1000;

/** Prechecks running at once; the rest queue, since a restart replays every outbox done together. */
export const DONE_PRECHECK_CONCURRENCY = 2;

/** Settled prechecks kept for reuse; the oldest goes first past this many (branch head, target head) pairs. */
export const DONE_PRECHECK_CACHE_MAX = 256;


/** camp: rebase check, then the branch's changed node tests and the static tests. rebase-only: the rebase check alone (kept for callers; no kind maps to it). */
export type PrecheckLane = 'camp' | 'rebase-only';

/** The lane a card's repo kind gets, or null when the precheck does not apply. GT is skipped: its lane only ever refused
 *  conflicts, and conflicts belong to the merge gate. */
export function precheckLane(kind: string | null | undefined): PrecheckLane | null {
  return kind === 'Camp' ? 'camp' : null;
}

export type RebaseResult = { ok: true } | { ok: false; files: string[]; detail: string };

/** state 'unrunnable': the run timed out or could not start, so it says nothing about the branch. */
export type TestRunResult = { state: 'pass' | 'fail'; output: string } | { state: 'unrunnable'; why: string };

export interface PrecheckInput {
  lane: PrecheckLane;
  branch: string;
  target: string;
  targetHead: string;
  /** null when the rebase could not be tried (git failure): the precheck then lets the done through. */
  rebase: RebaseResult | null;
  /** Test files the branch added or changed; empty skips the run. */
  changedTests: readonly string[];
  /** null when no run was made. */
  testRun: TestRunResult | null;
  /** null or absent when no static test ran. */
  staticRun?: StaticRunResult | null;
}

export interface PrecheckVerdict {
  /** Why the done is refused back to the worker, or null when it proceeds. */
  refusal: string | null;
  /** What to record on the log when the done proceeds. */
  evidence: string | null;
  /** Listed static tests the checkout does not have. */
  missingStatic?: string[];
  /** Red static tests let through because the target gave nothing to compare with. */
  unjudgedStatic?: string[];
}

/** The last `max` characters of `text`, trimmed. */
export function tailChars(text: string, max: number = DONE_PRECHECK_OUTPUT_MAX_CHARS): string {
  const t = text.trim();
  return t.length > max ? `...${t.slice(t.length - max)}` : t;
}

/** The node test runner's "tests N / pass N / fail N" summary as one line, from TAP or spec output; null when absent. */
export function parseTestSummary(output: string): string | null {
  const grab = (name: string): string | null => {
    const hits = [...output.matchAll(new RegExp(`^\\S\\s*${name}\\s+(\\d+)\\s*$`, 'gm'))];
    return hits.length ? hits[hits.length - 1][1] : null;
  };
  const tests = grab('tests');
  const pass = grab('pass');
  const fail = grab('fail');
  return tests !== null && pass !== null && fail !== null ? `# tests ${tests} # pass ${pass} # fail ${fail}` : null;
}

const short = (sha: string): string => sha.slice(0, 8);

/** The precheck's decision from what the rebase and the test run showed. Pure: no disk, git or processes. */
export function precheckVerdict(i: PrecheckInput): PrecheckVerdict {
  const onto = `${i.target} (${short(i.targetHead)})`;
  if (!i.rebase) return { refusal: null, evidence: `precheck skipped: the rebase onto ${onto} could not be tried` };
  // A conflict is the merge gate's: it resolves it or declines with the files. Refusing here kept those dones from it.
  if (!i.rebase.ok) return { refusal: null, evidence: `precheck skipped: conflicts with ${onto} in ${i.rebase.files.length} file(s); the merge gate resolves or declines` };
  const rebased = `rebased clean onto ${onto}`;
  if (i.lane === 'rebase-only') return { refusal: null, evidence: `${rebased}; tests not run on this lane` };
  const files = i.changedTests.join(' ');
  const fix = `Rebase onto ${i.target}, fix the failures, commit, then send your done again.`;
  if (i.testRun?.state === 'fail') {
    return {
      refusal: `branch ${i.branch} rebased onto ${onto} fails its own changed tests (${files}). Verbatim output:\n${tailChars(i.testRun.output)}\n${fix}`,
      evidence: null
    };
  }
  const failed = i.staticRun?.failed ?? [];
  if (failed.length) {
    return {
      refusal: `branch ${i.branch} rebased onto ${onto} fails static checks (${failed.map((f) => f.file).join(' ')}). New on this branch:\n${tailChars(failed.flatMap((f) => f.entries).join('\n'))}\nVerbatim output:\n${tailChars(failed.map((f) => f.output).join('\n'))}\n${fix}`,
      evidence: null
    };
  }
  const changed = !i.changedTests.length || !i.testRun ? 'no changed test files'
    : i.testRun.state === 'unrunnable' ? `changed tests not run: ${i.testRun.why}`
      : `changed tests green (${files}): ${parseTestSummary(i.testRun.output) ?? 'exit 0'}`;
  return { refusal: null, evidence: [rebased, changed, ...staticEvidence(i.staticRun, i.target)].join('; ') };
}

function staticEvidence(run: StaticRunResult | null | undefined, target: string): string[] {
  if (!run?.ran.length) return [];
  const green = run.ran.length - run.redOnTarget.length - run.unrunnable.length - run.unjudged.length;
  return [
    `static checks green (${green} ${green === 1 ? 'file' : 'files'})`,
    ...(run.redOnTarget.length ? [`already red on ${target}, nothing new: ${run.redOnTarget.join(' ')}`] : []),
    ...(run.unjudged.length ? [`red, not compared with ${target}: ${run.unjudged.join(' ')}`] : []),
    ...(run.unrunnable.length ? [`static checks not run: ${run.unrunnable.map((u) => `${u.file} (${u.why})`).join(' ')}`] : [])
  ];
}
