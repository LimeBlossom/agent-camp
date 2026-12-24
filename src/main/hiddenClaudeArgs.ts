import { DEFAULT_EFFORT, type EffortLevel } from '../shared/effort';

/** The argv of a hidden one-shot Claude session: Camp's effort rides in --settings like every other launch. */
export function hiddenClaudeArgs(o: { model: string; disallowedTools: string[]; addDirs: string[]; effort?: EffortLevel }): string[] {
  const args = [
    '--model', o.model,
    '--permission-mode', 'bypassPermissions',
    '--settings', JSON.stringify({ effortLevel: o.effort ?? DEFAULT_EFFORT }),
    ...(o.effort === 'max' ? ['--effort', 'max'] : []),
    '--disallowedTools', ...o.disallowedTools,
  ];
  for (const d of o.addDirs) args.push('--add-dir', d);
  return args;
}
