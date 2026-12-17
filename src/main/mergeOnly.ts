import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Published in the hive root while merge-only is on, for the Boss's floor tool; config.mergeOnly is the switch itself. */
export const MERGE_ONLY_FILE = 'merge-only.json';

export function publishMergeOnly(root: string, on: boolean): void {
  const file = join(root, MERGE_ONLY_FILE);
  if (!on) { rmSync(file, { force: true }); return; }
  writeFileSync(file + '.tmp', JSON.stringify({ since: new Date().toISOString() }));
  renameSync(file + '.tmp', file);
}

export function readMergeOnly(root: string): boolean {
  return existsSync(join(root, MERGE_ONLY_FILE));
}

/** The file is only a mirror of config; make the root agree with it at boot and, via reconcileMergeOnly, after a direct config.json edit. */
export function syncMergeOnlyFile(root: string, on: boolean): void {
  if (on !== readMergeOnly(root)) publishMergeOnly(root, on);
}
