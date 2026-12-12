/**
 * Pure display helpers for an agent's live background jobs (card 2282).
 * When the model turn is idle or stopped but child processes it started are
 * still running, the tile shows the running job and elapsed time instead of a
 * bare "stopped".
 */

export interface AgentJob {
  pid: number;
  label: string;
  startedAt: number;
  /** SIGSTOP'd (Camp's freeze path); absent while running. */
  stopped?: boolean;
}

/** Job poll interval while any tile shows a job, so a finished job leaves the tile promptly. */
export const AGENT_JOBS_POLL_ACTIVE_MS = 2000;
/** Job poll interval while no tile shows a job. */
export const AGENT_JOBS_POLL_IDLE_MS = 15000;
/** Tile re-render interval that keeps a job's elapsed text ticking. */
export const AGENT_JOBS_CLOCK_MS = 1000;

/** How long until the next job poll, given the tiles' current jobs. */
export function agentJobsPollMs(tiles: readonly Pick<AgentJobsTileState, 'jobs'>[]): number {
  return tiles.some((t) => (t.jobs?.length ?? 0) > 0) ? AGENT_JOBS_POLL_ACTIVE_MS : AGENT_JOBS_POLL_IDLE_MS;
}

/** The tile's elapsed-clock interval; null when it shows no job and needs no clock. */
export function agentJobsClockMs(jobs: readonly AgentJob[] | undefined): number | null {
  return jobs && jobs.length > 0 ? AGENT_JOBS_CLOCK_MS : null;
}

/** Notice surfaced on desktop/phone tiles when the runaway guard kills an orphaned job (card 2339). */
export interface AgentJobKillNotice {
  agentId: string;
  pids: number[];
  command: string;
  reason: string;
  killedAt: number;
}

/** Outcome of clearing an agent's background jobs (card 2339). */
export interface AgentJobClearResult {
  ok: boolean;
  agentId: string;
  killed: boolean;
  pids: number[];
  command: string;
  reason: string;
  error?: string;
}

/** Tile job state the renderer keeps per agent (card 2282 + card 2339). */
export interface AgentJobsTileState {
  id: string;
  jobs?: AgentJob[];
  jobKillNotice?: AgentJobKillNotice;
  /** Why the last Clear jobs from this tile failed; gone once a clear succeeds or no job is left. */
  jobClearError?: string;
}
export type AgentJobsTilePatch = Partial<Omit<AgentJobsTileState, 'id'>>;

/** Camp's job state as the renderer reads it over IPC. */
export interface AgentJobsTileApi {
  jobs(): Promise<Record<string, AgentJob[]>>;
  notices(): Promise<Record<string, AgentJobKillNotice>>;
  clear(agentId: string): Promise<AgentJobClearResult>;
}

/** The renderer's agent tiles (live and dormant). */
export interface AgentJobsTileStore {
  tiles(): readonly AgentJobsTileState[];
  update(agentId: string, patch: AgentJobsTilePatch): void;
}

export function sameAgentJobs(a: readonly AgentJob[] | undefined, b: readonly AgentJob[] | undefined): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    if (a![i].pid !== b![i].pid || a![i].label !== b![i].label || a![i].startedAt !== b![i].startedAt) return false;
    if (!!a![i].stopped !== !!b![i].stopped) return false;
  }
  return true;
}

function sameNotice(a: AgentJobKillNotice | undefined, b: AgentJobKillNotice | undefined): boolean {
  if (!a || !b) return a === b;
  return a.killedAt === b.killedAt && a.command === b.command && a.reason === b.reason
    && a.pids.length === b.pids.length && a.pids.every((p, i) => p === b.pids[i]);
}

/**
 * What a tile must change to match Camp's jobs and runaway notice; null when it already
 * matches. A notice Camp dropped (new session, clear) leaves the tile, and a clear error
 * goes once no job is left to clear.
 */
export function agentJobsTilePatch(
  tile: Omit<AgentJobsTileState, 'id'>,
  jobs: readonly AgentJob[] | undefined,
  notice: AgentJobKillNotice | null | undefined
): AgentJobsTilePatch | null {
  const nextJobs = jobs && jobs.length > 0 ? [...jobs] : undefined;
  const nextNotice = notice ?? undefined;
  const patch: AgentJobsTilePatch = {};
  let changed = false;
  if (!sameAgentJobs(tile.jobs, nextJobs)) { patch.jobs = nextJobs; changed = true; }
  if (!sameNotice(tile.jobKillNotice, nextNotice)) { patch.jobKillNotice = nextNotice; changed = true; }
  if (tile.jobClearError && !nextJobs) { patch.jobClearError = undefined; changed = true; }
  return changed ? patch : null;
}

/** Bring every tile's jobs and runaway notice in line with Camp's. */
export async function refreshAgentJobTiles(api: AgentJobsTileApi, store: AgentJobsTileStore): Promise<void> {
  const [jobs, notices] = await Promise.all([api.jobs(), api.notices()]);
  for (const tile of store.tiles()) {
    const patch = agentJobsTilePatch(tile, jobs[tile.id], notices[tile.id]);
    if (patch) store.update(tile.id, patch);
  }
}

/**
 * Clear jobs from a tile. On success the tile re-reads Camp's state; on a refusal or an IPC
 * failure it keeps its jobs (so Clear stays available) and shows why.
 */
export async function clearAgentJobsFromTile(
  api: AgentJobsTileApi,
  store: AgentJobsTileStore,
  agentId: string
): Promise<AgentJobClearResult | null> {
  let res: AgentJobClearResult | null = null;
  let failure = '';
  try {
    res = await api.clear(agentId);
    if (!res?.ok) failure = res?.error || res?.reason || 'Camp refused the clear';
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure) {
    store.update(agentId, { jobClearError: failure });
    return res;
  }
  store.update(agentId, { jobClearError: undefined });
  try {
    await refreshAgentJobTiles(api, store);
  } catch {
    // The next poll reconciles the tile.
  }
  return res;
}

/** Tile line for a failed clear or a runaway kill; the failure wins because it needs Lime to act. */
export function agentJobsAlertLine(
  notice: AgentJobKillNotice | null | undefined,
  clearError: string | null | undefined
): string | null {
  if (clearError) return `Could not clear jobs: ${clearError}`;
  return agentJobKillNoticeLine(notice);
}

/** Short tile note for a runaway-guard kill; null when there is no notice. */
export function agentJobKillNoticeLine(notice: AgentJobKillNotice | null | undefined): string | null {
  if (!notice) return null;
  const label = notice.command || (notice.pids.length > 0 ? `pid ${notice.pids[0]}` : 'background job');
  return `Runaway job killed: ${label}`;
}

const isMidStep = (status: string): boolean =>
  status === 'working' || status === 'thinking' || status === 'compacting';

/** Compact elapsed duration: "45s", "7m", "1h 12m". */
export function formatJobElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const totalMin = Math.floor(sec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/** Multi-line tooltip listing every running background job and its elapsed time. */
export function agentJobsTooltip(jobs: readonly AgentJob[], now = Date.now()): string {
  return jobs
    .map((j) => `${j.label || `pid ${j.pid}`} · ${formatJobElapsed(Math.max(0, now - j.startedAt))}${j.stopped ? ' · stopped' : ''}`)
    .join('\n');
}

/** "1 job running", "2 jobs stopped", "2 jobs running, 1 stopped". */
export function agentJobsCountText(jobs: readonly AgentJob[]): string {
  const noun = jobs.length === 1 ? '1 job' : `${jobs.length} jobs`;
  const stopped = jobs.filter((j) => j.stopped).length;
  if (stopped === 0) return `${noun} running`;
  if (stopped === jobs.length) return `${noun} stopped`;
  const running = jobs.length - stopped;
  return `${running === 1 ? '1 job' : `${running} jobs`} running, ${stopped} stopped`;
}

/** Context-line text when an idle/stopped agent still has live background jobs; null otherwise. */
export function agentJobsInfoLine(opts: {
  status: string;
  halted?: boolean;
  stoppedWhy?: string;
  jobs?: readonly AgentJob[];
  now?: number;
}): string | null {
  const jobs = opts.jobs;
  if (!jobs || jobs.length === 0 || isMidStep(opts.status)) return null;
  const now = opts.now ?? Date.now();
  const first = jobs[0];
  const count = agentJobsCountText(jobs);
  const label = first.label ? `: ${first.label}` : '';
  const elapsed = formatJobElapsed(Math.max(0, now - first.startedAt));
  const prefix = opts.halted || opts.stoppedWhy ? 'stopped · ' : '';
  return `${prefix}${count}${label} · ${elapsed}`;
}

/** Short badge override ("1 job" / "2 jobs") with full tooltip when idle/stopped with live jobs; null otherwise. */
export function agentJobsBadge(opts: {
  status: string;
  halted?: boolean;
  jobs?: readonly AgentJob[];
  now?: number;
}): { label: string; title: string } | null {
  const jobs = opts.jobs;
  if (!jobs || jobs.length === 0 || isMidStep(opts.status)) return null;
  const now = opts.now ?? Date.now();
  return {
    label: jobs.length === 1 ? '1 job' : `${jobs.length} jobs`,
    title: agentJobsTooltip(jobs, now)
  };
}
