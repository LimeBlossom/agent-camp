// A green WWR gate run answers for the same change on a target that has moved since, when the tested change merges
// onto the moved target cleanly and gives exactly the commit about to land. When either side touched Core source, the
// Core tests project compiles on that commit first (gtCarryCheck.ts). What only Unity reads of the target's commits lands untested:
// the next gate run reports a break there as a red target (redBaselineCard.ts).
import type { HiveManager } from './hive';
import type { CampSuitePlan } from './campMergeSuite';
import { checkCarriedCore, touchesCoreSource } from './gtCarryCheck';
import { defaultGit } from './harnessFfMerge';
import { GT_RED_BASELINE_NOTE, type GitCmd, gtTreeOf } from './gtMergeSuite';
import { GT_GREEN_LOG_PATHS, gtSuiteReadPaths, keptGtGreen } from './gtSuiteKey';
import { type GreenRun, isHeadRow } from './hiveSuiteLanding';

/** Files the gate reads that the target may change under a green before the gate runs again. The largest move that
 *  cost a green run from 12/20 to 12/22 changed 35. */
export const GT_GREEN_CARRY_MAX_FILES_DEFAULT = 40;
/** git merge-tree exits with this when the merge has conflicts. */
const MERGE_CONFLICT_STATUS = 1;
const SHORT_SHA = 8;

/** The gtGreenCarryMaxFiles setting as the gate uses it: unset means the default, and anything but a whole number of
 *  1 or more is refused and counts as the default. */
export function gtGreenCarryMaxFiles(value: unknown): { max: number; refused?: string } {
  if (value === undefined || value === null) return { max: GT_GREEN_CARRY_MAX_FILES_DEFAULT };
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? { max: value } : { max: GT_GREEN_CARRY_MAX_FILES_DEFAULT, refused: String(value) };
}

const refusedLogged = new WeakMap<HiveManager, string>();
function maxFilesFor(hive: HiveManager): number {
  const { max, refused } = gtGreenCarryMaxFiles(hive.ffMergeDeps?.gtGreenCarryMaxFiles?.());
  if (refused !== refusedLogged.get(hive)) {
    if (refused === undefined) refusedLogged.delete(hive); else refusedLogged.set(hive, refused);
    if (refused !== undefined) hive.appendLog({ kind: 'gt-green-carry-setting-refused', value: refused, used: max, reason: 'gtGreenCarryMaxFiles must be a whole number of 1 or more' });
  }
  return max;
}

function filesBetween(git: GitCmd, repo: string, from: string, to: string): string[] | undefined {
  const diff = git(repo, ['diff', '--name-only', '--no-renames', '-z', from, to]);
  return diff.status === 0 ? diff.stdout.split('\0').filter(Boolean) : undefined;
}

type MovedPlan = { branch: string; target: string; candidate: string };

/** The branch and target tips as one string, or undefined when git cannot name both. */
function tipsOf(git: GitCmd, repo: string, plan: MovedPlan): string | undefined {
  const read = [plan.branch, plan.target].map((ref) => git(repo, ['rev-parse', '--verify', ref]));
  return read.every((r) => r.status === 0) ? read.map((r) => r.stdout.trim()).join(' ') : undefined;
}

/** The branch's newest green gate run, carried to this base and candidate, or undefined with the reason logged. */
async function carriedGtGreen(hive: HiveManager, plan: MovedPlan, fresh: CampSuitePlan, cardId?: string): Promise<{ line: string; ranOn: GreenRun } | undefined> {
  const git = hive.ffMergeDeps?.git ?? defaultGit;
  const rows = hive.loadSavedGreenSuites() as Record<string, unknown>;
  const newest = Object.entries(rows).reverse().find(([key, v]) => isHeadRow(v) && v.branch === plan.branch && key.startsWith(`${fresh.repo}\0`) && (!cardId || !v.cardId || v.cardId === cardId));
  if (!newest || !isHeadRow(newest[1])) return undefined;
  // A green carried before is judged against the run behind it, so moves add up against the limit.
  const ran: GreenRun = newest[1].ranOn ?? { base: newest[0].split('\0')[1] ?? '', candidate: newest[1].candidate, line: newest[1].line };
  if (!ran.base || ran.base === fresh.base) return undefined;
  const named = { ...(cardId ? { id: cardId } : {}), branch: plan.branch, target: plan.target, from: ran.base, to: fresh.base };
  const refuse = (reason: string, extra: Record<string, unknown> = {}): undefined => {
    hive.appendLog({ kind: 'gt-green-dropped', ...named, reason, ...extra });
    return undefined;
  };
  // Its failures were matched against the old target's: the moved target may no longer have them.
  if (ran.line.includes(GT_RED_BASELINE_NOTE)) return refuse('red-baseline');
  if (git(fresh.repo, ['merge-base', '--is-ancestor', ran.base, fresh.base]).status !== 0) return refuse('target-rewound');
  const merged = git(fresh.repo, ['merge-tree', '--write-tree', `--merge-base=${ran.base}`, ran.candidate, fresh.base]);
  if (merged.status !== 0) return refuse(merged.status === MERGE_CONFLICT_STATUS ? 'conflict' : 'git-failed');
  const freshTree = gtTreeOf(fresh.repo, fresh.candidate, git);
  // The branch gained work, or the job's rebase gave something other than the tested change on the moved target.
  if (!freshTree || merged.stdout.split('\n')[0].trim() !== freshTree) return refuse('changed');
  const moved = filesBetween(git, fresh.repo, ran.base, fresh.base);
  const tested = filesBetween(git, fresh.repo, ran.base, ran.candidate);
  if (!moved || !tested) return refuse('git-failed');
  const read = gtSuiteReadPaths(hive, moved);
  const shown = { readCount: read.length, read: read.slice(0, GT_GREEN_LOG_PATHS) };
  const max = maxFilesFor(hive);
  if (read.length > max) return refuse('too-many-files', { ...shown, max });
  const both = read.filter((p) => tested.includes(p));
  if (both.length) return refuse('same-file', { ...shown, both: both.slice(0, GT_GREEN_LOG_PATHS) });
  hive.loadBatchVerdicts();
  // A batch judged this tree at the moved target: that verdict answers, not the older run.
  const judged = () => hive.gtBatchVerdicts.has(`${fresh.repo}\0${freshTree}`);
  const declined = () => [plan.candidate, fresh.rebasedFrom, fresh.candidate].some((tip) => tip && hive.batchDeclinedTips.has(`${fresh.repo}\0${tip}`));
  if (judged()) return undefined;
  if (declined()) return refuse('batch-declined', shown);
  const tipsBefore = tipsOf(git, fresh.repo, plan);
  // Last, so no refusal above ever costs a Core run.
  const check = touchesCoreSource([...read, ...gtSuiteReadPaths(hive, tested)])
    ? await checkCarriedCore(hive, { repo: fresh.repo, branch: plan.branch, target: plan.target, candidate: fresh.candidate })
    : undefined;
  if (check && !check.ok) return refuse(check.reason, { ...shown, ...check.row });
  // The build takes minutes: what the green rested on is asked again, and an answer it cannot get counts as a change.
  const stale = () => {
    try {
      // Drops the head rows of closed and reassigned cards.
      hive.sweepSuiteQueueState();
      return !tipsBefore || tipsOf(git, fresh.repo, plan) !== tipsBefore || !(newest[0] in hive.loadSavedGreenSuites()) || judged() || declined();
    } catch (error) {
      console.error('[green carry re-check]', error);
      return true;
    }
  };
  if (check && stale()) return refuse('stale-after-check', { ...shown, ...check.row });
  hive.appendLog({ kind: 'gt-green-carried', ...named, candidate: fresh.candidate, ...shown, ...check?.row });
  return { line: `${ran.line} (green on ${ran.base.slice(0, SHORT_SHA)}, carried over ${read.length} changed file${read.length === 1 ? '' : 's'})`, ranOn: ran };
}

/** The green line a WWR done keeps when its target moved under a finished green run: the same files read (gtSuiteKey.ts),
 *  else a clean merge of the tested change that passes the Core check where it needs one. Saved for the moved target, so
 *  a later replay merges on it. Undefined means the gate runs. */
export async function movedTargetGtGreen(hive: HiveManager, plan: MovedPlan, fresh: CampSuitePlan, cardId?: string): Promise<string | undefined> {
  const kept = keptGtGreen(hive, plan, fresh, cardId);
  if (kept !== undefined) {
    hive.saveGreenSuite(fresh, kept, { branch: plan.branch, cardId, gt: true });
    return kept;
  }
  const carried = await carriedGtGreen(hive, plan, fresh, cardId);
  if (carried) hive.saveGreenSuite(fresh, carried.line, { branch: plan.branch, cardId, ranOn: carried.ranOn });
  return carried?.line;
}
