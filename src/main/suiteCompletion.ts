/** One judge for whether a node test run finished, shared by the done-path Camp suite (campMergeSuite) and the
 *  merge preflight's node suite (mergePreflight). Both read the same run, so they must agree on whether it completed. */

/** A TAP line marked with node's todo directive: a known failure that node reports without failing the run. */
export const TODO_DIRECTIVE = / # TODO(?:\s|$)/;

export interface SuiteOutcome {
  /** The run's totals (the TAP plan's totals, or the reporter's summary); undefined when none were printed. */
  totals?: { tests: number; failed: number };
  /** The exit status; null when the process was ended by a signal. */
  exitStatus: number | null;
  signal?: string | null;
  /** The run was killed by its timeout. */
  timedOut?: boolean;
  /** Failing tests reported, not counting todo tests. */
  failures: number;
}

/** Why the run did not complete, named for the reader; null when it did. */
export function suiteIncompleteReason(o: SuiteOutcome): string | null {
  if (o.timedOut) return 'it was killed by the timeout before it finished';
  if (o.exitStatus === null && o.signal) return `it was killed by signal ${o.signal}`;
  if (!o.totals) return 'no plan line: it printed no totals';
  if (o.totals.tests === 0) return 'zero tests ran';
  if (o.exitStatus === 0 && (o.totals.failed !== 0 || o.failures > 0)) {
    return `exit 0 but the totals count ${o.totals.failed} failed and ${o.failures} failing tests were reported`;
  }
  if (o.exitStatus !== 0 && o.failures === 0 && !o.totals.failed) {
    return `exit ${o.exitStatus} with no failing test reported`;
  }
  return null;
}
