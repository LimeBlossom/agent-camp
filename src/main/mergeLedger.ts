import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RuleSkipRow } from './ruleCheck';

/** Tasks from the hive ledger, or null when it cannot be read or holds no task list. */
export function mergeLedgerTasks(hiveRoot: string): readonly unknown[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: unknown };
    return Array.isArray(raw.tasks) ? raw.tasks : null;
  } catch {
    return null;
  }
}

/** The merge tool's rule-check-skipped row (it runs outside Camp's process). A failed write never stops the merge. */
export function logMergeRuleSkip(hiveRoot: string | undefined, row: Omit<RuleSkipRow, 'kind'>): void {
  if (!hiveRoot) return;
  try { fs.appendFileSync(path.join(hiveRoot, 'log.jsonl'), JSON.stringify({ ts: Date.now(), kind: 'rule-check-skipped', ...row }) + '\n'); } catch { /* logging only */ }
}
