import { CAMP_EFFORT } from '../shared/effort';

/** The argv of a hidden one-shot Claude session: Camp's effort rides in --settings like every other launch. */
export function hiddenClaudeArgs(o: { model: string; disallowedTools: string[]; addDirs: string[] }): string[] {
  const args = [
    '--model', o.model,
    '--permission-mode', 'bypassPermissions',
    '--settings', JSON.stringify({ effortLevel: CAMP_EFFORT }),
    '--disallowedTools', ...o.disallowedTools,
  ];
  for (const d of o.addDirs) args.push('--add-dir', d);
  return args;
}
