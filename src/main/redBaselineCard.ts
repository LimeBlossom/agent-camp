// HiveManager: a WWR target that is red on its own gate baseline goes to the pool as one fix card per repo and target.
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import type { GtRedBaseline } from './gtMergeSuite';
import { ROOT_CAUSE_STEPS, rootCauseBrief } from './flakeCard';
import { MERGE_KIND_PROJECT } from './workspacePaths';

export const RED_BASELINE_NAMES_MAX = 40;
const RED_BASELINE_PRIORITY = 'high';

type RedBaselineCard = HiveTask & { redBaseline?: { repo: string; target: string; failing: string[] } };

function content(red: GtRedBaseline, target: string, failing: readonly string[], firstSeen: string) {
  const title = `${MERGE_KIND_PROJECT.GT} ${target} is red: ${failing.length} failing test${failing.length === 1 ? '' : 's'}`;
  const intro = `The Camp merge gate ran the tests on ${target} of ${red.repo} and they fail there, so merges pass while these stay red. First seen red at ${firstSeen}.`;
  const names = failing.slice(0, RED_BASELINE_NAMES_MAX);
  const more = failing.length > names.length ? [`and ${failing.length - names.length} more`] : [];
  return {
    title,
    description: [intro, '', 'Failing tests:', ...names.map((t) => `- ${t}`), ...more].join('\n'),
    brief: rootCauseBrief(intro, [...names, ...more])
  };
}

/** Never throws: the gate result does not depend on the card. */
export function redBaselineSeen(this: HiveManager, red: GtRedBaseline, target: string): void {
  try {
    const ledger = (this.readLedger() ?? []) as RedBaselineCard[];
    const open = ledger.find((t) => !!t && t.status !== 'done' && (t.status as string) !== 'closed' && t.redBaseline?.repo === red.repo && t.redBaseline.target === target);
    const before = open?.redBaseline?.failing ?? [];
    // A Core-only run says nothing about the other lanes, so their failures stay on the card.
    const kept = red.lanes === 'core' ? before.filter((t) => !t.startsWith('Core: ')) : [];
    const failing = [...new Set([...kept, ...red.failing])].sort();
    const redBaseline = { repo: red.repo, target, failing };
    if (open) {
      if (failing.length === before.length && failing.every((t) => before.includes(t))) return;
      const firstSeen = /First seen red at (\w+)\./.exec(String(open.description ?? ''))?.[1] ?? red.base.slice(0, 8);
      const ok = this.patchTask(open.id, { ...content(red, target, failing, firstSeen), redBaseline } as unknown as Partial<Omit<HiveTask, 'id'>>);
      this.appendLog({ kind: ok ? 'red-baseline-card-updated' : 'red-baseline-card-update-refused', id: open.id, target, failing: failing.length });
      return;
    }
    let id = `red-baseline-${Date.now().toString(36)}`;
    for (let n = 2; ledger.some((t) => !!t && t.id === id); n++) id = `red-baseline-${Date.now().toString(36)}-${n}`;
    const card = { id, ...content(red, target, failing, red.base.slice(0, 8)), redBaseline, steps: ROOT_CAUSE_STEPS.map((s) => ({ ...s })), bugOrigin: { candidates: [], unknown: 'red target baseline: not searched' }, assignment: 'pool', project: MERGE_KIND_PROJECT.GT, status: 'todo', dependsOn: [], priority: RED_BASELINE_PRIORITY, tests: false, createdAt: new Date().toISOString() } as unknown as HiveTask;
    const ok = this.addTask(card);
    this.appendLog({ kind: ok ? 'red-baseline-card-filed' : 'red-baseline-card-refused', id, target, failing: failing.length });
  } catch (e) {
    this.appendLog({ kind: 'red-baseline-card-failed', target, reason: e instanceof Error ? e.message.split('\n')[0] : String(e) });
  }
}
