/**
 * The compact `model-pick` event written to log.jsonl for every fresh-start engine pick:
 * what was picked and, for each rung ranked above it, a reason code with the small numbers
 * the balancer compared. Pure; main/agentPick.ts calls it, nothing here changes the pick.
 */
import { DEFAULT_ENGINE_THRESHOLDS, type Candidate, type EngineReadings, type EngineThresholds } from './engineChoice';
import { entryLabel } from '../shared/modelEntry';
import type { AgentWalk } from '../shared/modelTiers';
import type { TierPick } from './tierPick';

/** Why a rung above the chosen one was passed over. */
export type SkipCode = 'hold' | 'cap' | 'full' | 'balance' | 'pinned' | 'card-engine';

export interface SkippedRung { entry: string; why: SkipCode; used?: number; max?: number; chosenUsed?: number }

export interface ModelPickInput {
  agentId: string;
  card?: string;
  step?: Record<string, unknown>;
  difficulty?: string;
  walk: AgentWalk;
  pick: TierPick;
  candidateOf: (e: AgentModelEntryLike) => Candidate;
  readings: EngineReadings;
  thresholds?: Partial<EngineThresholds>;
  previous?: string;
  sendBacks?: number;
}
type AgentModelEntryLike = AgentWalk['walk'][number]['entry'];

const used = (c: Candidate, readings: EngineReadings): number | undefined => {
  const p = c.engine ? readings[c.engine]?.percent : undefined;
  return p === undefined ? undefined : Math.round(p);
};

export function buildModelPick(i: ModelPickInput): Record<string, unknown> {
  const { walk, pick } = i;
  const full = i.thresholds?.fullPercent ?? DEFAULT_ENGINE_THRESHOLDS.fullPercent;
  const chosen = pick.entry ? entryLabel(pick.entry) : null;
  const at = pick.pinned || pick.cardEngine ? walk.walk.findIndex((w) => entryLabel(w.entry) === chosen) : pick.index;
  const above = pick.entry ? (at >= 0 ? walk.walk.slice(0, at) : []) : walk.walk;
  const chosenCand = pick.entry ? i.candidateOf(pick.entry) : undefined;
  const chosenUsed = chosenCand ? used(chosenCand, i.readings) : undefined;
  const assignmentReason = !chosen ? undefined : pick.cardEngine ? 'card-engine' : pick.pinned ? 'manual-pick' : walk.escalated ? 'escalation' : i.sendBacks ? 'send-back' : pick.index < 0 ? 'fallback' : 'tier';
  const skipped: SkippedRung[] = above.map((w) => {
    const c = i.candidateOf(w.entry);
    const u = used(c, i.readings);
    const base = { entry: entryLabel(w.entry), ...(u !== undefined ? { used: u } : {}) };
    if (pick.cardEngine || pick.cardEngineSkipped?.waits) return { entry: base.entry, why: 'card-engine' as const };
    if (pick.pinned) return { entry: base.entry, why: 'pinned' as const };
    if (c.blocked) return { ...base, why: 'hold' as const };
    const max = w.entry.maxPercent;
    if (max !== undefined && (u ?? 0) >= max) return { ...base, why: 'cap' as const, max };
    if ((u ?? 0) >= full) return { ...base, why: 'full' as const };
    return { ...base, why: 'balance' as const, ...(chosenUsed !== undefined ? { chosenUsed } : {}) };
  });
  const reserved = walk.reservedAway.map((r) => ({ entry: r.model ? `${r.provider}/${r.model}` : r.provider, why: 'kind-reserved', until: r.until }));
  return {
    kind: 'model-pick', agentId: i.agentId,
    ...(i.card ? { card: i.card } : {}),
    ...(i.step ? { step: i.step } : {}),
    ...(i.difficulty ? { difficulty: i.difficulty } : {}),
    ...(assignmentReason ? { assignmentReason } : {}),
    tiers: walk.tiers, chosen, ...(pick.tier ? { tier: pick.tier } : {}),
    ...(i.previous ? { previous: i.previous } : {}),
    ...(pick.pinned ? { pinned: true } : {}),
    ...(pick.cardEngine ? { cardEngine: true } : {}),
    ...(pick.cardEngineSkipped ? { cardEngineSkipped: pick.cardEngineSkipped } : {}),
    ...(pick.quotaBlocked ? { quotaBlocked: true } : {}),
    ...(pick.full ? { allFull: true } : {}),
    skipped,
    ...(reserved.length ? { reserved } : {}),
    ...(walk.excluded.length ? { excluded: walk.excluded.map((x) => ({ entry: entryLabel(x.entry), why: 'placement' })) } : {})
  };
}

/** The log.jsonl row for a completed switch, or null when it changed nothing. */
export function switchLogRow(p: { manual?: boolean; from: string; to: string; resetAtMs?: number }, agentId: string): Record<string, unknown> | null {
  if (p.from === p.to) return null;
  return { kind: p.manual ? 'model-switch' : 'limit-switch', agentId, from: p.from, to: p.to, resetAt: p.resetAtMs ? new Date(p.resetAtMs).toISOString() : undefined };
}
