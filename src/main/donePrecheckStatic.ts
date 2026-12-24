/** The static tests the done precheck always runs on the Camp repo. Each scans the whole tree, so a branch can turn one
 *  red without changing any test file. */
export const DEFAULT_DONE_PRECHECK_STATIC_TESTS: readonly string[] = [
  'test/typecheck.test.cjs',
  'test/no-fixed-sleeps.test.cjs',
  'test/main-line-ceiling.test.cjs',
  'test/no-raw-mkdtemp.test.cjs',
  'test/no-fixture-git-config-writes.test.cjs',
  'test/no-realtime-voice.test.cjs',
  'test/camp-git-ref-qualified.test.cjs',
  'test/merge-tool-off-main-thread-looie5.test.cjs',
  'test/design-prose-cell-611.test.cjs',
  'test/hive-split-surface.test.cjs',
  'test/boss-exception-decider-949.test.cjs',
  'test/dotnet-agents-slice.test.cjs',
  'test/merge-wait-typed-2397.test.cjs',
  'test/theme-packs.test.cjs',
  'test/snip-3-note.test.cjs'
];

const TEST_PATH = /^test\/[\w.-]+\.test\.cjs$/;

/** The configured list, or the default when unset or when any entry is not a test/*.test.cjs path (it becomes a node
 *  argument). An empty list runs none. */
export function staticTestList(value: unknown): readonly string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string' && TEST_PATH.test(v)) ? value : DEFAULT_DONE_PRECHECK_STATIC_TESTS;
}

/** The identity lines of one failing test's error message: diff markers, colour codes and tsc positions removed. */
export function errorEntries(name: string, block: readonly string[]): string[] {
  const entries: string[] = [];
  for (const raw of block) {
    // A tsc position moves with any edit above it, so it is not part of the error's identity.
    const line = raw.replace(/\x1b\[[\d;]*m/g, '').trim().replace(/^[+-](\s+|$)/, '').replace(/,$/, '').replace(/\(\d+,\d+\)/g, '');
    if (line && !/^([[\]]|- \[\]|\[\]|actual - expected)$/.test(line)) entries.push(`${name}: ${line}`);
  }
  return entries;
}

/** Each line of each failing test's error block in a TAP run, under that test's name. */
function failureEntries(tap: string, tree: string): string[] {
  const entries: string[] = [];
  const lines = tap.split(tree).join('<tree>').split('\n');
  let name = '';
  for (let i = 0; i < lines.length; i++) {
    const failed = /^\s*not ok \d+ - (.*)$/.exec(lines[i]);
    if (failed) { name = failed[1]; continue; }
    const error = /^(\s*)error: (.*)$/.exec(lines[i]);
    if (!error || !name) continue;
    const scalar = /^[|>]-?$/.test(error[2]);
    const block = scalar ? [] : [error[2]];
    while (scalar && i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > error[1].length)) block.push(lines[++i]);
    entries.push(...errorEntries(name, block));
    name = '';
  }
  return entries;
}

export interface StaticOutput { output: string; tree: string }

const shape = (entry: string): string => entry.replace(/\d+/g, '#');
const numbers = (entry: string): number[] => (entry.match(/\d+/g) ?? []).map(Number);

const UNREADABLE = 'the run failed with no readable failure line';
/** The runner's word for a file that crashed or exited: it says nothing about why. */
const opaque = (entry: string): boolean => entry === UNREADABLE || entry.endsWith(": 'test failed'");

/** The branch entries the target does not have: a line matches when only its numbers differ and none has grown. */
export function unmatchedEntries(branch: readonly string[], target: readonly string[]): string[] {
  const theirs = [...target];
  return branch.filter((entry) => {
    const at = theirs.findIndex((other) => {
      if (opaque(entry) || shape(other) !== shape(entry)) return false;
      const was = numbers(other);
      return numbers(entry).every((n, i) => n <= was[i]);
    });
    if (at < 0) return true;
    theirs.splice(at, 1);
    return false;
  });
}

/** The failure lines of the branch run that the target's run of the same test does not already have. The same line with
 *  no number grown is the target's (an over-limit file left alone or shrunk); null base means the target is green.
 *  Null when both crashed with nothing to tell the crashes apart. */
export function newStaticFailures(branch: StaticOutput, base: StaticOutput | null): string[] | null {
  const read = (run: StaticOutput): string[] => {
    const entries = failureEntries(run.output, run.tree);
    return entries.length ? entries : [UNREADABLE];
  };
  const theirs = base ? read(base) : [];
  const crashedOnBase = theirs.some(opaque);
  const fresh = unmatchedEntries(read(branch), theirs);
  return crashedOnBase && fresh.length && fresh.every(opaque) ? null : fresh;
}

export interface StaticRunResult {
  /** Listed tests that ran. */
  ran: string[];
  /** Red, with something the target does not have. */
  failed: Array<{ file: string; entries: string[]; output: string }>;
  /** Red on both, nothing new. */
  redOnTarget: string[];
  /** Timed out or could not start, so it says nothing about the branch. */
  unrunnable: Array<{ file: string; why: string }>;
  /** Red, with no readable target run to compare with. */
  unjudged: string[];
}
