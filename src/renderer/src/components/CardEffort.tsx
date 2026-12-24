import { useSyncExternalStore, type CSSProperties } from 'react';
import { currentStep } from '@shared/cardSteps';
import { DEFAULT_EFFORT, EFFORT_LEVELS, isEffortLevel, type EffortLevel } from '@shared/effort';
import type { HiveTask } from './TasksKanban';

// One config subscription shared by every card on the board.
let campEffort: EffortLevel = DEFAULT_EFFORT;
let started = false;
const listeners = new Set<() => void>();
const take = (effort: unknown) => {
  campEffort = isEffortLevel(effort) ? effort : DEFAULT_EFFORT;
  listeners.forEach((l) => l());
};
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    void window.cth.getConfig().then((c) => take(c.effort));
    window.cth.onConfigChanged((c) => take(c.effort));
  }
  return () => { listeners.delete(listener); };
}
const useCampEffort = () => useSyncExternalStore(subscribe, () => campEffort, () => campEffort);

/** The effort this card's sessions run at, and where it comes from (main/effortSetting.ts). */
function cardEffort(task: HiveTask, camp: EffortLevel): { effort: EffortLevel; from: 'step' | 'card' | 'camp' } {
  const step = currentStep(task)?.effort;
  if (step) return { effort: step, from: 'step' };
  if (isEffortLevel(task.effort)) return { effort: task.effort, from: 'card' };
  return { effort: camp, from: 'camp' };
}
const FROM_LABEL = { step: 'step override', card: 'card override', camp: 'Camp setting' };
const small: CSSProperties = { fontSize: 11, color: 'var(--cth-ink-500)' };

export function CardEffortLabel({ task }: { task: HiveTask }) {
  const { effort, from } = cardEffort(task, useCampEffort());
  return <>effort {effort}{from === 'camp' ? '' : ' (override)'}</>;
}

/** The card's difficulty and its effort override; Lime needs no reason to set either. */
export function CardEffortPicker({ task }: { task: HiveTask }) {
  const camp = useCampEffort();
  const { effort, from } = cardEffort(task, camp);
  return (
    <span data-testid="card-effort" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, ...small }}>
      {task.difficulty ?? 'normal'}
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        effort
        <select
          value={isEffortLevel(task.effort) ? task.effort : ''}
          onChange={(e) => { void window.cth.hivePatchTask(task.id, { effort: isEffortLevel(e.target.value) ? e.target.value : undefined }); }}
          style={{ fontSize: 11, padding: '1px 4px' }}
        >
          <option value="">Camp ({camp})</option>
          {EFFORT_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
      </label>
      <span>runs at {effort}, {FROM_LABEL[from]}</span>
    </span>
  );
}
