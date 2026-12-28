/**
 * Daily cleanup of Unity broker results: a run folder under any `unity-results` dir whose
 * newest file is older than the cutoff is deleted. Lime 2026-10-14: keep 7 days.
 *
 * Only direct children of a folder literally named `unity-results` are ever removed, and a
 * symlinked child is skipped. Age is the newest mtime anywhere inside the run, so a run an
 * agent is still writing outputs into, or that is mid-flight, stays.
 */
import type nodeFs from 'node:fs';
import { basename, join } from 'node:path';
import { plainFs, removeTreeSync } from './removeTree';

export const UNITY_RESULTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const UNITY_RESULTS_PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;
const RESULTS_DIR_NAME = 'unity-results';

/** The fs subset pruning touches; tests pass an in-memory stand-in. */
export type PruneFs = Pick<typeof nodeFs, 'lstatSync' | 'readdirSync'> & { removeTreeSync(path: string): void };
/** The unpatched fs, so a packaged build among the results is sized and dated as the file it is. */
const diskFs: PruneFs = { lstatSync: plainFs.lstatSync, readdirSync: plainFs.readdirSync, removeTreeSync };

export interface PruneEntry { path: string; bytes: number; newestMs: number }
export interface PruneReport { deleted: PruneEntry[]; kept: number; freedBytes: number; errors: string[] }

/** Newest mtime and total size of a tree, never following symlinks. */
export function treeStats(path: string, fs: PruneFs = diskFs): { newestMs: number; bytes: number } {
  const st = fs.lstatSync(path);
  let newestMs = st.mtimeMs;
  let bytes = st.isFile() ? st.size : 0;
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(path)) {
      const child = treeStats(join(path, name), fs);
      if (child.newestMs > newestMs) newestMs = child.newestMs;
      bytes += child.bytes;
    }
  }
  return { newestMs, bytes };
}

/** Every `unity-results` folder the broker can write: `<scratchRoot>/<agent>/unity-results`
 *  and the fallback `<hiveRoot>/agents/<agent>/unity-results`. */
export function unityResultsDirs(hiveRoot: string | null, scratchRoot: string | null, fs: PruneFs = diskFs): string[] {
  const parents = [scratchRoot, hiveRoot ? join(hiveRoot, 'agents') : null].filter((p): p is string => !!p);
  const out: string[] = [];
  for (const parent of parents) {
    let agents: string[] = [];
    try { agents = fs.readdirSync(parent); } catch { continue; }
    for (const a of agents) {
      const dir = join(parent, a, RESULTS_DIR_NAME);
      try { if (fs.lstatSync(dir).isDirectory()) out.push(dir); } catch { /* none */ }
    }
  }
  return out;
}

export function pruneUnityResults(dirs: string[], nowMs: number, maxAgeMs = UNITY_RESULTS_MAX_AGE_MS, dryRun = false, fs: PruneFs = diskFs): PruneReport {
  const report: PruneReport = { deleted: [], kept: 0, freedBytes: 0, errors: [] };
  const cutoff = nowMs - maxAgeMs;
  for (const dir of dirs) {
    if (basename(dir) !== RESULTS_DIR_NAME) { report.errors.push(`not a ${RESULTS_DIR_NAME} dir: ${dir}`); continue; }
    let runs: string[] = [];
    try { runs = fs.readdirSync(dir); } catch (e) { report.errors.push(`${dir}: ${(e as Error).message}`); continue; }
    for (const run of runs) {
      const path = join(dir, run);
      try {
        if (fs.lstatSync(path).isSymbolicLink()) { report.kept++; continue; }
        const { newestMs, bytes } = treeStats(path, fs);
        if (newestMs >= cutoff) { report.kept++; continue; }
        if (!dryRun) fs.removeTreeSync(path);
        report.deleted.push({ path, bytes, newestMs });
        report.freedBytes += bytes;
      } catch (e) {
        report.errors.push(`${path}: ${(e as Error).message}`);
      }
    }
  }
  return report;
}
