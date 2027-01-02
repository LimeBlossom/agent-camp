/** A broker run's owner.json: which Camp process owns the run, and what the next Camp needs to take it over. */
import { basename, join } from 'node:path';
import { disk, os_ } from './unityBrokerOs';
import type { AssetMount } from './unityAssetMounts';
import type { RunMemoryPlan } from './unityMemory';

/** What the next broker needs to adopt a run that outlives its Camp. */
export interface RunOwnerInfo { startedMs: number; timeoutSec: number; project: string }

/** Written into a run's results folder when the broker starts it: which Camp process owns the run,
 *  and (for an agent run) when it started, its timeout and its project, so a broker started by a
 *  Camp restart can adopt it. */
export function writeRunOwner(resultsDir: string, run?: RunOwnerInfo & { /** A rerun's folder is <reqId>-N. */ reqId: string }): void {
  try { disk.writeFileSync(join(resultsDir, 'owner.json'), JSON.stringify({ pid: process.pid, start: procStartTicks(process.pid), ...run }) + '\n', 'utf8'); } catch { /* the run still works; it just looks unowned */ }
}

/** Facts about a run that only exist after owner.json is first written: the asset mounts it made and the
 *  systemd scope it runs in, so an adopting broker can undo the one and re-bound the other. */
export interface RunOwnerExtra { mounts?: AssetMount[]; createdMounts?: string[]; scopeUnit?: string; memory?: RunMemoryPlan; /** The upper folder of the run's shared Library layer. */ library?: string }

/** Merges `patch` into the run's owner.json; a missing or unreadable file is left alone. */
export function updateRunOwner(resultsDir: string, patch: RunOwnerExtra & { startedMs?: number; repeat?: unknown; importEndedMs?: number; unityPids?: number[] }): void {
  try {
    const file = join(resultsDir, 'owner.json');
    const cur = JSON.parse(disk.readFileSync(file, 'utf8'));
    disk.writeFileSync(file, JSON.stringify({ ...cur, ...patch }) + '\n', 'utf8');
  } catch { /* the run works without it; an adoption just cannot clean up after it */ }
}

/** The run extras of an owner.json. */
export function extraOwner(owner: unknown): RunOwnerExtra {
  const o = (owner ?? {}) as Record<string, unknown>;
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  const mounts = Array.isArray(o.mounts)
    ? o.mounts.filter((m): m is AssetMount => !!m && typeof (m as AssetMount).src === 'string' && typeof (m as AssetMount).dst === 'string')
    : [];
  return {
    ...(mounts.length ? { mounts } : {}),
    ...(strs(o.createdMounts).length ? { createdMounts: strs(o.createdMounts) } : {}),
    ...(typeof o.scopeUnit === 'string' && o.scopeUnit ? { scopeUnit: o.scopeUnit } : {})
  };
}

/** The run fields of an owner.json, or null when it has none (a run started before card 2417). */
export function adoptableOwner(owner: unknown): RunOwnerInfo | null {
  const o = owner as Partial<RunOwnerInfo> | null;
  if (!o || typeof o !== 'object') return null;
  if (typeof o.startedMs !== 'number' || !Number.isFinite(o.startedMs)) return null;
  if (typeof o.timeoutSec !== 'number' || !(o.timeoutSec > 0)) return null;
  if (typeof o.project !== 'string' || !o.project) return null;
  return { startedMs: o.startedMs, timeoutSec: o.timeoutSec, project: o.project };
}

function procStartTicks(pid: number): string | null {
  try {
    const stat = disk.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
}

/** The request a results folder belongs to: the one its owner.json names, if the folder is that name
 *  or a -N of it (the agent can write its own folder), else the folder's name. */
export function runReqId(resultsDir: string): string {
  const folder = basename(resultsDir);
  let reqId: unknown;
  try { reqId = JSON.parse(disk.readFileSync(join(resultsDir, 'owner.json'), 'utf8')).reqId; } catch { return folder; }
  if (typeof reqId !== 'string' || !folder.startsWith(`${reqId}-`)) return folder;
  return /^\d+$/.test(folder.slice(reqId.length + 1)) ? reqId : folder;
}

/** The latest results folder of a request: <base>/<reqId>, or the last -N whose owner.json names it. */
export function runFolder(resultsBase: string, reqId: string): string {
  let latest = join(resultsBase, reqId);
  for (let n = 2; disk.existsSync(join(resultsBase, `${reqId}-${n}`)); n++) {
    const next = join(resultsBase, `${reqId}-${n}`);
    if (runReqId(next) === reqId) latest = next;
  }
  return latest;
}

/** True when the Camp process that recorded this run is still alive and is not this process (a pid reused by something else does not count). */
export function ownedByOtherLiveCamp(resultsDir: string): boolean {
  let owner: { pid?: unknown; start?: unknown };
  try { owner = JSON.parse(disk.readFileSync(join(resultsDir, 'owner.json'), 'utf8')); } catch { return false; }
  if (typeof owner.pid !== 'number' || !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid === process.pid) return false;
  try { os_.kill(owner.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false; }
  const now = procStartTicks(owner.pid);
  return typeof owner.start !== 'string' || now === null || now === owner.start;
}
