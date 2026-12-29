// The check a carried WWR green (gtGreenCarry.ts) passes when Core source is involved: the Core projects build on the
// commit about to land. No gate run covered that commit, and a rename in one file breaks a new call in another with no
// conflict. A build, not the Core lane: on 2026-12-26 a build took 28 s from nothing and 4 s warm, and the 9 passed
// Core-only lane runs in log.jsonl took 412 to 2108 s.
import type { HiveManager } from './hive';
import { errorText } from './gtLaneOutput';
import { touchesUnity } from './gtMergeSuite';
import { deadlineError, raceDeadline } from './jobDeadline';
import { gateRunOutsideQueue, laneSuiteRun } from './suiteLaneRuns';

/** Holds the wait for the gate worktree too. Past it the full gate runs, which waits for the same worktree. */
export const GT_CARRY_CHECK_TIMEOUT_MS = 5 * 60_000;
const FAILING_SHOWN = 8;
const ERROR_CHARS = 300;

/** Top-level names starting with this are Core projects (Core, Core.Tests, Core.Learn and the rest). */
const CORE_PREFIX = 'Core';
/** What a .NET build may read outside those folders: linked source, project files and build settings. */
const BUILD_INPUT = /\.(cs|csproj|props|targets)$|(^|\/)(global\.json|nuget\.config)$/i;

/** True when a path may change what the Core build compiles. Unity's own folders never do. */
export function touchesCoreSource(paths: readonly string[]): boolean {
  return paths.some((p) => !touchesUnity([p]) && (p.startsWith(CORE_PREFIX) || BUILD_INPUT.test(p)));
}

export type CarryCheckReason = 'core-check-failed' | 'core-check-timed-out' | 'core-check-not-run';
export type CarryCheck =
  | { ok: true; row: { coreCheck: 'passed'; coreCheckMs: number } }
  | { ok: false; reason: CarryCheckReason; row: Record<string, unknown> };

/** Builds Core on `candidate`, where a quit drain can see and end it. Never throws: whatever keeps it from passing is a
 *  reason not to carry. */
export async function checkCarriedCore(hive: HiveManager, at: { repo: string; branch: string; target: string; candidate: string }): Promise<CarryCheck> {
  const startedAt = Date.now();
  const { repo, branch, target, candidate } = at;
  const refused = async (reason: CarryCheckReason, row: Record<string, unknown>): Promise<CarryCheck> => {
    const coreCheckMs = Date.now() - startedAt;
    // The full gate runs next: with a drain holding, it must not start under a Camp that is about to quit.
    while (hive.gateDrainWait) await hive.gateDrainWait;
    return { ok: false, reason, row: { candidate, coreCheckMs, ...row } };
  };
  try {
    const errors = await gateRunOutsideQueue(hive, branch, () => laneSuiteRun(hive, 'gt', { repo, candidate }, async (abort) => {
      try {
        return await raceDeadline(hive.gtCoreCheckRunner(repo, candidate, abort.signal), hive.gtCoreCheckTimeoutMs, 'WWR carry check');
      } catch (error) {
        abort.abort(error);
        throw error;
      }
    }));
    if (errors.length) return await refused('core-check-failed', { failing: errors.slice(0, FAILING_SHOWN) });
    return { ok: true, row: { coreCheck: 'passed', coreCheckMs: Date.now() - startedAt } };
  } catch (error) {
    const output = errorText(error);
    if (output.includes('\n')) hive.appendLog({ kind: 'gt-lane-output', target, repo, revision: candidate, output });
    const timedOut = deadlineError(error) || (error as { killed?: boolean } | null)?.killed === true;
    return refused(timedOut ? 'core-check-timed-out' : 'core-check-not-run', { error: output.split('\n')[0].slice(0, ERROR_CHARS) });
  }
}
