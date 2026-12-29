/** The window's idle reasons, read off diagnosePoolNoProposal so they cannot disagree with the pool stall log. */
import { diagnosePoolNoProposal, poolStallCauses, readyPoolCards, refusedPoolCount, workerFitsCard, type PoolState, type PoolWorker, type PoolWorkerDiagnosis } from './poolAssignment';
import { poolNeeds, queuedPoolCard, type PoolCard } from '../shared/poolCard';
import { takesProject } from '../shared/poolProjects';
import type { IdleReason, IdleReasonCode, PoolIdleReport } from '../shared/poolIdle';

export interface PoolIdleInput {
  /** Workers the pool pass leaves out of its state on purpose. */
  skipped: Readonly<Record<string, 'pinned' | 'keptRunning'>>;
  /** The worker this pass just claimed a card for. */
  claimed?: string;
}

/** Why none of the `ready` cards suits `w`, from the diagnosis's mismatch blockers. */
function mismatch(w: PoolWorker, d: PoolWorkerDiagnosis, ready: readonly PoolCard[]): IdleReason | null {
  if (d.blockers.includes('projectsMismatch')) return { code: 'projects' };
  if (d.blockers.includes('kindsMismatch')) return { code: 'kinds' };
  if (d.blockers.includes('needsMismatch')) {
    const counts = new Map<string, number>();
    for (const c of ready) {
      if (!takesProject(w.projects, c.project as string)) continue;
      const missing = poolNeeds(c).find((n) => !w.needs?.includes(n));
      if (missing) counts.set(missing, (counts.get(missing) ?? 0) + 1);
    }
    const top = [...counts].sort((a, b) => b[1] - a[1])[0];
    return top ? { code: 'needs', need: top[0], count: top[1] } : { code: 'noFit' };
  }
  if (d.blockers.includes('noSingleCardMatch')) return { code: 'noFit' };
  return null;
}

/** One reason per idle worker. Holds that outlast the queue come first; queue mismatches after; no guess when nothing blocks. */
function workerReason(w: PoolWorker, d: PoolWorkerDiagnosis, ready: readonly PoolCard[], state: PoolState, queuedAny: boolean): IdleReason | null {
  if (w.quota) return w.quota;
  if (d.onHold) return { code: w.holdWhy ?? 'onHold' };
  if (d.busyCards) return { code: 'ownCard' };
  if (d.wakingMail) return { code: 'mail' };
  if (w.startPending) return { code: 'starting' };
  if (state.closingTime) return { code: 'closing' };
  if (state.restartPending) return { code: 'restart' };
  if (!queuedAny) return { code: 'noCards' };
  if (!ready.length) return { code: 'noReady' };
  const miss = mismatch(w, d, ready);
  if (miss) return miss;
  const fits = ready.filter((c) => workerFitsCard(w, c));
  if (fits.length && !fits.some((c) => state.canLaunch?.(w, c) ?? true)) return state.launchRefusal?.(w, fits[0]) ?? { code: 'noModel' };
  if (!d.idle) return { code: 'notFree' };
  return { code: 'unknown' };
}

/** The window shows a worker's reason only while its status reads idle, so a working worker's entry stays hidden there. */
export function poolIdleReport(cards: readonly PoolCard[], state: PoolState, input: PoolIdleInput): PoolIdleReport {
  // Without the launch probe: workerReason probes only the workers nothing else explains.
  const diag = diagnosePoolNoProposal(cards, state, { probeLaunch: false });
  const ready = readyPoolCards(cards, state);
  const queuedAny = cards.some((c) => c.status === 'todo' && queuedPoolCard(c));
  const workers: Record<string, IdleReason> = {};
  for (const id of state.notInPool ?? []) workers[id] = { code: 'notInPool' };
  for (const [id, code] of Object.entries(input.skipped)) workers[id] = { code };
  const all: Array<{ id: string; reason: IdleReason; fits: boolean }> = [];
  let starting = false;
  diag.workers.forEach((d, i) => {
    const w = state.workers[i];
    if (d.id === input.claimed) return;
    const reason = workerReason(w, d, ready, state, queuedAny);
    if (!reason) return;
    workers[d.id] = reason;
    const fits = ready.some((c) => workerFitsCard(w, c));
    if (reason.code === 'starting' && fits) starting = true;
    all.push({ id: d.id, reason, fits });
  });

  const waiting = ready.length + refusedPoolCount(cards, !!state.mergeOnly, state.switchedOff);
  if (!waiting || input.claimed || starting || !all.length) return { workers };
  // A worker that could take a waiting card is why it is not being picked up, busy or not.
  const able = all.filter((o) => o.fits);
  if (able.length) return { workers, headline: { count: waiting, ...mostCommon(able) } };
  // The stall log's words, without its count and card ids: the headline already counts.
  const cause = poolStallCauses(cards, state, true)[0]?.replace(/^\d+ /, '').replace(/ \([^()]*\)$/, '');
  if (cause) return { workers, headline: { count: waiting, reason: { code: 'cause' as IdleReasonCode, text: cause } } };
  return { workers, headline: { count: waiting, ...mostCommon(all) } };
}

function mostCommon(found: ReadonlyArray<{ id: string; reason: IdleReason }>): { reason: IdleReason; who: string[] } {
  const tally = new Map<string, { reason: IdleReason; who: string[] }>();
  for (const { id, reason } of found) {
    const key = [reason.code, reason.provider, reason.need].join();
    const seen = tally.get(key) ?? { reason, who: [] };
    seen.who.push(id);
    tally.set(key, seen);
  }
  return [...tally.values()].sort((a, b) => b.who.length - a.who.length)[0];
}
