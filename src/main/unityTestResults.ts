/** What a -runTests run's results XML says: whether any test ran, and why a run with failures failed. */
import { join } from 'node:path';
import { disk } from './unityBrokerOs';

export const DEFAULT_TEST_RESULTS = 'test-results.xml';
const NO_TESTS_REASON = 'no tests ran: the -testFilter matched nothing (NUnit wants namespace-qualified names, not bare class names)';

/** The -testResults file a -runTests run writes: the one buildUnityArgs pinned into the
 *  results folder, else the default name the broker adds. */
function testResultsPath(args: string[], resultsDir: string): string {
  const i = args.indexOf('-testResults');
  return i >= 0 && args[i + 1] ? args[i + 1] : join(resultsDir, DEFAULT_TEST_RESULTS);
}

/** Why a -runTests run did not run any test, or null. A filter that matches nothing exits
 *  0 with no results.xml (or total="0"), which must not read as green. */
export function testRunProblem(args: string[] | undefined, resultsDir: string): string | null {
  if (!args || !args.includes('-runTests')) return null;
  let xml: string;
  try { xml = disk.readFileSync(testResultsPath(args, resultsDir), 'utf8'); } catch { return `${NO_TESTS_REASON}; no results.xml was written`; }
  const m = /<test-run\b[^>]*\btotal="(\d+)"/.exec(xml);
  if (!m) return `${NO_TESTS_REASON}; results.xml has no <test-run total>`;
  return Number(m[1]) === 0 ? `${NO_TESTS_REASON}; results.xml total is 0` : null;
}

/** The line Unity writes once a -runTests run has finished and some test failed. A log with it
 *  ran its tests to the end, so its failure is the tests', not an environment cause. */
export const TESTS_FAILED_LINE = /^Test run completed\. Exiting with code 2 \(Failed\)\./m;
function unescapeXml(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** The first failing test in a results XML as "<fullname>: <first message line>", or null. */
function firstFailure(xml: string): string | null {
  const starts = [...xml.matchAll(/<test-case\b([^>]*)>/g)];
  for (let i = 0; i < starts.length; i++) {
    const attrs = starts[i][1];
    if (!/\bresult="Failed"/.test(attrs)) continue;
    const name = /\bfullname="([^"]*)"/.exec(attrs)?.[1] ?? /\bname="([^"]*)"/.exec(attrs)?.[1] ?? '?';
    const end = i + 1 < starts.length ? starts[i + 1].index ?? xml.length : xml.length;
    const body = xml.slice(starts[i].index ?? 0, end);
    const msg = /<message><!\[CDATA\[([\s\S]*?)\]\]>/.exec(body)?.[1].trim().split('\n')[0].trim() ?? '';
    const text = unescapeXml(msg).slice(0, 160);
    return text ? `${unescapeXml(name)}: ${text}` : unescapeXml(name);
  }
  return null;
}

/** The reason for a -runTests run whose tests failed: the counts from its results XML and the
 *  first failure. Null when there is no results XML with a failed count to name. */
export function testFailureReason(args: string[] | undefined, resultsDir: string): string | null {
  if (!args || !args.includes('-runTests')) return null;
  let xml: string;
  try { xml = disk.readFileSync(testResultsPath(args, resultsDir), 'utf8'); } catch { return null; }
  const run = /<test-run\b([^>]*)>/.exec(xml);
  if (!run) return null;
  const count = (key: string): number | null => {
    const m = new RegExp(`\\b${key}="(\\d+)"`).exec(run[1]);
    return m ? Number(m[1]) : null;
  };
  const total = count('total');
  const failed = count('failed');
  if (total === null || failed === null || failed === 0) return null;
  const passed = count('passed') ?? 0;
  const skipped = count('skipped') ?? 0;
  const first = firstFailure(xml);
  return `tests failed: ${failed} of ${total} (${passed} passed, ${skipped} skipped)${first ? `; first: ${first}` : ''}`;
}
