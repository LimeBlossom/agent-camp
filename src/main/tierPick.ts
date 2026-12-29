/**
 * Picking an agent's engine over its tier walk (shared/modelTiers.ts resolveAgentWalk).
 * Each tier is balanced on its own with the usual rules (engineChoice.ts balanceEngines);
 * the walk usually leaves a tier when no entry has room. A Medium worker can also
 * use its configured Strong Sol fallback when the Medium winner is near its cutoff.
 * Pure, so test/model-tiers.test.cjs can pin it.
 */
import { balanceEngines, describeReading, getEngineThresholds, LOCKOUT_TIE_MS, minutesUntil, type Candidate, type EngineReadings, type EngineThresholds } from './engineChoice';
import { entryLabel, sameEntry, type AgentModelEntry } from '../shared/modelEntry';
import { defaultTierFor, HARD_MODEL_WAIT, imageOnlyAway, TIERS, type AgentWalk, type Escalation, type Tier } from '../shared/modelTiers';
import { isLocalModel } from './localEngine';
import { describeReservation, reservationCovers } from '../shared/reservations';
import type { PinSource } from './modelSwitch';
import { isSonnetOrBelow, sonnetRefusal } from '../shared/noSonnet';

export interface TierPickInput {
  walk: AgentWalk;
  /** The candidate for an entry: its meter, label and any refusal. */
  candidateOf: (e: AgentModelEntry) => Candidate;
  readings: EngineReadings;
  nowMs: number;
  thresholds?: Partial<EngineThresholds>;
  /** A pin the caller found usable; it wins while its entry is not refused or reserved away. */
  pin?: AgentModelEntry | null;
  /** Where the pin came from, for the reason and the ledger. */
  pinSource?: PinSource;
  /** Lime's explicit model override on the card; wins first regardless of tier, balance, or pin. */
  cardEngine?: AgentModelEntry | null;
  /** Set when the card engine may not run for this agent at all: the pick waits and names the reason. */
  cardEngineRefusal?: string;
}

/** Why the card's set engine was not started. `waits`: nothing else may start in its place. */
export interface CardEngineSkip {
  entry: string;
  why: 'sonnet' | 'image-only' | 'refused' | 'blocked' | 'no-quota' | 'hard-step';
  detail?: string;
  waits: boolean;
}

export interface TierPick {
  entry: AgentModelEntry | null;
  tier?: Tier;
  /** Index into walk.walk; -1 for a pin, card engine, or no pick. */
  index: number;
  reason: string;
  /** Nothing on the walk can take work until a reset: the agent waits. */
  quotaBlocked: boolean;
  /** Every tier was full and the soonest reset was taken. */
  full?: boolean;
  pinned?: boolean;
  cardEngine?: boolean;
  /** Set when the card names an engine and this pick is not it. */
  cardEngineSkipped?: CardEngineSkip;
  /** Where the pin came from, set whenever there was one, honoured or not. */
  pinSource?: PinSource;
}

const SOL_GROUP = 'strong (Sol fallback)';
const ART_FALLBACK_GROUP = 'art fallback';
const WRITING_GROUP = 'writing model';
const CARD_ENGINE_GROUP = 'card engine';
/** The group an entry of `walk` belongs to: the card's own engine, reserved, the art fallback, its tier, or the Sol fallback's own step so two Strong groups never read alike. */
export const walkGroupOf = (walk: Pick<AgentWalk, 'mediumFallback'>, w: { entry: AgentModelEntry; tier: Tier; preferred?: boolean; fallback?: boolean; writingModel?: boolean; cardEngine?: boolean }): string =>
  w.cardEngine ? CARD_ENGINE_GROUP : w.fallback ? ART_FALLBACK_GROUP : w.writingModel ? WRITING_GROUP : w.preferred ? 'reserved' : w.tier === 'strong' && walk.mediumFallback && sameEntry(w.entry, walk.mediumFallback) ? SOL_GROUP : w.tier;
const groupLabel = (g: string): string => (g === 'reserved' ? 'reserved' : g === ART_FALLBACK_GROUP || g === WRITING_GROUP || g === CARD_ENGINE_GROUP ? g : `tier ${g}`);
const MEDIUM_NEAR_CUTOFF_POINTS = 5;

/** The runnable, reservation-filtered walk is authoritative for hard-step overrides. */
export function hardStepEntry(walk: AgentWalk, entry: AgentModelEntry): AgentModelEntry | undefined {
  if (!entry.model || (entry.provider === 'claude' && isLocalModel(entry.model))) return undefined;
  return walk.walk.find((w) => sameEntry(w.entry, entry))?.entry;
}

/** Why a card's engine pin cannot run on the step `walk` is for, or undefined when it can. Quota is not a reason
 *  here: a full engine gets its room back. `refusal` is why the agent may not run the entry at all. */
export function cardEngineIneligible(walk: AgentWalk, entry: AgentModelEntry, refusal?: string | null): string | undefined {
  if (refusal) return refusal;
  if (walk.noSonnet && isSonnetOrBelow(entry)) return sonnetRefusal(walk.noSonnet);
  const away = imageOnlyAway(walk, entry);
  if (away) return away;
  if (walk.difficulty !== 'hard' || hardStepEntry(walk, entry)) return undefined;
  if (!entry.model || (entry.provider === 'claude' && isLocalModel(entry.model))) return 'a hard step needs a named model that is not local';
  const ruledOut = walk.excluded.find((x) => sameEntry(x.entry, entry));
  if (ruledOut) return ruledOut.reason;
  const reservedBy = walk.reservedAway.find((r) => reservationCovers(r, entry));
  if (reservedBy) return describeReservation(reservedBy);
  const allowed = walk.walk.map((w) => entryLabel(w.entry)).join(', ');
  return `a hard ${walk.kind ? `${walk.kind} ` : ''}step runs only on ${allowed || 'a strong model, and none is available'}`;
}

export function hardStepEntryHasRoom(input: Pick<TierPickInput, 'candidateOf' | 'readings'>, entry: AgentModelEntry): boolean {
  const c = input.candidateOf(entry);
  return !c.blocked && (c.engine ? input.readings[c.engine]?.percent ?? 0 : 0) < (entry.maxPercent ?? 100);
}

/** Why the card's set engine cannot start now, or null when it can. An engine the hard step rules out,
 *  or one this work never runs on, gives way to the walk; every other reason is a wait for that engine. */
export function cardEngineSkip(
  input: Pick<TierPickInput, 'walk' | 'candidateOf' | 'readings' | 'cardEngineRefusal'>,
  engine: AgentModelEntry
): CardEngineSkip | null {
  const entry = entryLabel(engine);
  if (input.walk.noSonnet && isSonnetOrBelow(engine)) return { entry, why: 'sonnet', detail: sonnetRefusal(input.walk.noSonnet), waits: false };
  const away = imageOnlyAway(input.walk, engine);
  if (away) return { entry, why: 'image-only', detail: away, waits: false };
  if (input.cardEngineRefusal) return { entry, why: 'refused', detail: input.cardEngineRefusal, waits: true };
  if (input.walk.difficulty === 'hard') {
    const onHardWalk = hardStepEntry(input.walk, engine);
    if (!onHardWalk) {
      const detail = input.walk.excluded.find((x) => sameEntry(x.entry, engine))?.reason;
      return { entry, why: 'hard-step', ...(detail ? { detail } : {}), waits: false };
    }
    if (!hardStepEntryHasRoom(input, onHardWalk)) return { entry, why: 'no-quota', waits: true };
    return null;
  }
  return input.candidateOf(engine).blocked ? { entry, why: 'blocked', waits: true } : null;
}

const CARD_ENGINE_SKIP_TEXT: Record<CardEngineSkip['why'], string> = {
  sonnet: 'below the model this work needs', 'image-only': 'refused', refused: 'refused', blocked: 'out or refused', 'no-quota': 'no available quota', 'hard-step': 'ineligible for the hard step'
};

/** Why the card's engine was set aside, in the words the card and the pick reason carry. */
export const cardEngineSkipText = (skip: CardEngineSkip): string =>
  (skip.why === 'sonnet' || skip.why === 'image-only') && skip.detail ? skip.detail : `${CARD_ENGINE_SKIP_TEXT[skip.why]}${skip.detail ? `: ${skip.detail}` : ''}`;

/** The note that says why the card's engine is not running, or null for a wait on quota or an outage. */
export function cardEngineNote(skip: CardEngineSkip, step: string): string | null {
  if (skip.waits) return skip.why === 'refused' ? `engine ${skip.entry} ${cardEngineSkipText(skip)}. The card waits for it.` : null;
  return `engine ${skip.entry} not used on ${step}: ${cardEngineSkipText(skip)}. It stays on the card and applies again on a step that allows it.`;
}

function cardEngineWait(input: TierPickInput, engine: AgentModelEntry, skip: CardEngineSkip): TierPick {
  const id = input.candidateOf(engine).engine;
  const at = id ? input.readings[id]?.roomAtMs : undefined;
  const next = at !== undefined && Number.isFinite(at) && at > input.nowMs
    ? `next room in ${minutesUntil(at, input.nowMs)} (${skip.entry})`
    : 'next room: when its next check passes';
  const why = `${CARD_ENGINE_SKIP_TEXT[skip.why]}${skip.detail ? `: ${skip.detail}` : ''}`;
  return { entry: null, index: -1, quotaBlocked: true, cardEngineSkipped: skip, reason: `waiting for card engine ${skip.entry} (${why}); ${next}` };
}

/** Distinct groups in walk order, each with the indices that belong to it. */
function groupsOf(groups: readonly string[]): Array<{ group: string; idx: number[] }> {
  const out: Array<{ group: string; idx: number[] }> = [];
  groups.forEach((g, i) => {
    // Contiguous runs only: a worker's Medium walk lists Sol right after medium and the rest of strong last.
    const hit = out[out.length - 1];
    if (hit && hit.group === g) hit.idx.push(i); else out.push({ group: g, idx: [i] });
  });
  return out;
}

/** The escalated tier when the card's walk is escalated above the pin's own tier: the pin
 *  is then set aside for this start (it stays in place for later, non-escalated ones). */
export function pinOutrankedBy(walk: AgentWalk, pin: AgentModelEntry): Tier | undefined {
  if (!walk.escalated) return undefined;
  const to = walk.escalated.tier ?? 'top';
  const at = walk.walk.find((w) => sameEntry(w.entry, pin));
  const own = at?.tier ?? defaultTierFor(pin.model);
  return TIERS.indexOf(to) < TIERS.indexOf(own) ? to : undefined;
}

/** A persistent agent's fresh-start pick. In order: the card's set engine, or a wait for it;
 *  a usable pin; the first group (reserved entries, then each walked tier) whose balancer finds room, with a measured
 *  headroom comparison for the configured Medium-to-Sol fallback; when every entry
 *  is capped, spent or refused, a wait naming each tier's meters and the next room; else
 *  the entry past the soft cutoff whose room comes back first. */
export function pickAgentEntry(input: TierPickInput): TierPick {
  const { walk, readings, nowMs } = input;
  const src = input.pinSource ? ` (${input.pinSource})` : '';
  const pinNote: string[] = [];
  const refused = (e: AgentModelEntry): string | null => (walk.noSonnet && isSonnetOrBelow(e) ? sonnetRefusal(walk.noSonnet) : imageOnlyAway(walk, e));
  const skipped = input.cardEngine ? cardEngineSkip(input, input.cardEngine) : null;
  if (input.cardEngine && !skipped) {
    const at = walk.walk.findIndex((w) => entryLabel(w.entry) === entryLabel(input.cardEngine!));
    return {
      entry: input.cardEngine, ...(at >= 0 ? { tier: walk.walk[at].tier } : {}), index: -1, cardEngine: true, quotaBlocked: false,
      reason: `card engine ${entryLabel(input.cardEngine)}`
    };
  }
  if (input.cardEngine && skipped?.waits) return cardEngineWait(input, input.cardEngine, skipped);
  if (skipped) pinNote.push(`card engine ${skipped.entry} ignored: ${cardEngineSkipText(skipped)}`);
  const withSkip = (p: TierPick): TierPick => (skipped ? { ...p, cardEngineSkipped: skipped } : p);
  const outranked = input.pin ? pinOutrankedBy(walk, input.pin) : undefined;
  if (input.pin && outranked) pinNote.push(`pin ${entryLabel(input.pin)}${src} ignored: card escalated to ${outranked}`);
  else if (input.pin && refused(input.pin)) pinNote.push(`pin ${entryLabel(input.pin)}${src} ignored: ${refused(input.pin)}`);
  else if (input.pin) {
    const reservedBy = walk.reservedAway.find((r) => reservationCovers(r, input.pin!));
    const onHardWalk = walk.difficulty === 'hard' ? hardStepEntry(walk, input.pin) : undefined;
    if (reservedBy) pinNote.push(`pin ${entryLabel(input.pin)}${src} ignored: ${describeReservation(reservedBy)}`);
    else if (walk.difficulty === 'hard' && !onHardWalk) pinNote.push(`pin ${entryLabel(input.pin)}${src} ignored: ineligible for the hard step`);
    else if (onHardWalk && !hardStepEntryHasRoom(input, onHardWalk)) pinNote.push(`pin ${entryLabel(input.pin)}${src} ignored: no available quota`);
    else if (!input.candidateOf(input.pin).blocked) {
      const at = walk.walk.findIndex((w) => entryLabel(w.entry) === entryLabel(input.pin!));
      return withSkip({
        entry: input.pin, ...(at >= 0 ? { tier: walk.walk[at].tier } : {}), index: -1, pinned: true, quotaBlocked: false,
        ...(input.pinSource ? { pinSource: input.pinSource } : {}),
        reason: `pinned to ${entryLabel(input.pin)}${src}`
      });
    }
  }
  const withPin = (p: TierPick): TierPick => (input.pin && input.pinSource ? { ...p, pinSource: input.pinSource } : p);
  return withPin(withSkip(walkPick(input, pinNote)));
}

function mediumHeadroomIndex(input: TierPickInput, cands: readonly Candidate[], medium: number): number {
  const { walk, readings, nowMs } = input;
  const fallback = walk.mediumFallback;
  const native = cands[medium];
  if (!fallback || !native.engine || native.maxPercent !== undefined) return -1;

  const thresholds = getEngineThresholds({ engineThresholds: input.thresholds });
  const { percent: used, lockoutMs } = readings[native.engine] ?? {};
  if (used === undefined || used < thresholds.fullPercent - MEDIUM_NEAR_CUTOFF_POINTS || lockoutMs === undefined) return -1;

  const index = walk.walk.findIndex((w) => w.tier === 'strong' && !w.preferred && sameEntry(w.entry, fallback));
  if (index < 0) return -1;
  const sol = cands[index];
  const { percent: solUsed, lockoutMs: solLockout } = sol.engine ? readings[sol.engine] ?? {} : {};
  if (solUsed === undefined || solLockout === undefined || !(used - solUsed >= thresholds.headroomMargin)
    || !(lockoutMs - solLockout >= LOCKOUT_TIE_MS)) return -1;

  const pick = balanceEngines([sol], readings, nowMs, { thresholds });
  return pick && !pick.full ? index : -1;
}

function walkPick(input: TierPickInput, pinNote: string[]): TierPick {
  const { walk, readings, nowMs } = input;
  if (walk.blocked) return {
    entry: null, index: -1, quotaBlocked: true,
    reason: [...pinNote, ...(walk.difficulty === 'hard' ? [HARD_MODEL_WAIT] : []), `quota blocked: ${walk.blocked}`].join('; ')
  };
  if (!walk.walk.length) return walk.difficulty === 'hard'
    ? { entry: null, index: -1, quotaBlocked: true, reason: [...pinNote, HARD_MODEL_WAIT, 'no eligible model is configured or runnable'].join('; ') }
    : { entry: null, index: -1, quotaBlocked: false, reason: 'every entry is ruled out; keeping the current engine' };

  const cands: Candidate[] = walk.walk.map((w) => ({
    ...input.candidateOf(w.entry),
    ...(walk.difficulty === 'hard' && !hardStepEntry(walk, w.entry) ? { blocked: true } : {}),
    ...(w.entry.maxPercent !== undefined ? { maxPercent: w.entry.maxPercent } : {})
  }));
  const options = { thresholds: input.thresholds };
  const used = (i: number): number | undefined => { const e = cands[i].engine; return e ? readings[e]?.percent : undefined; };
  const prefix = [
    ...(walk.escalated ? [`escalated to ${walk.escalated.tier ?? 'top'} (${walk.escalated.reason}: ${walk.escalated.detail})`] : []),
    ...(walk.widened ? [walk.widened] : []),
    ...pinNote
  ];
  const notes = walk.notes;
  const join = (parts: string[]) => [...prefix, ...parts, ...notes].join('; ');
  const left: string[] = [];
  const groups = groupsOf(walk.walk.map((w) => walkGroupOf(walk, w)));
  for (const { group, idx } of groups) {
    const p = balanceEngines(idx.map((i) => cands[i]), readings, nowMs, options);
    if (p && !p.full) {
      const index = idx[p.index];
      const sol = group === 'medium' ? mediumHeadroomIndex(input, cands, index) : -1;
      if (sol >= 0) {
        return {
          entry: walk.walk[sol].entry, tier: walk.walk[sol].tier, index: sol, quotaBlocked: false,
          reason: join([...left, `${groupLabel(SOL_GROUP)}: Medium headroom favored ${describeReading(cands[sol], readings)} over tier medium: ${p.reason}`])
        };
      }
      return { entry: walk.walk[index].entry, tier: walk.walk[index].tier, index, quotaBlocked: false, reason: join([...left, `${groupLabel(group)}: ${p.reason}`]) };
    }
    left.push(`${groupLabel(group)}: no entry has room (${idx.map((i) => describeReading(cands[i], readings)).join(', ')})`);
  }

  const capped = (i: number): boolean => cands[i].maxPercent !== undefined && (used(i) ?? 0) >= cands[i].maxPercent!;
  const spent = (i: number): boolean => (used(i) ?? 0) >= 100;
  const soft = cands.map((_, i) => i).filter((i) => !cands[i].blocked && !capped(i) && !spent(i));
  if (!soft.length) {
    const describeOut = (i: number): string => cands[i].blocked
      ? `${cands[i].label} refused`
      : `${describeReading(cands[i], readings)}${capped(i) ? ` (cap ${cands[i].maxPercent}%)` : ''}`;
    const tiers = groups.map(({ group, idx }) => `${groupLabel(group)}: ${idx.map(describeOut).join(', ')}`);
    const timed = cands.map((c, i) => ({ i, at: c.engine ? readings[c.engine]?.roomAtMs : undefined }))
      .filter((x): x is { i: number; at: number } => x.at !== undefined && Number.isFinite(x.at))
      .sort((a, b) => a.at - b.at)[0];
    const next = timed ? `next room in ${minutesUntil(timed.at, nowMs)} (${cands[timed.i].label})` : 'next room: reset time unknown';
    return { entry: null, index: -1, quotaBlocked: true, reason: join([`waiting: every walked entry is capped, spent or refused`, ...tiers, next]) };
  }
  const p = balanceEngines(soft.map((i) => cands[i]), readings, nowMs, options)!;
  const index = soft[p.index];
  return { entry: walk.walk[index].entry, tier: walk.walk[index].tier, index, quotaBlocked: false, full: true, reason: join([`every tier is full`, ...left, p.reason]) };
}

/** Agent-pick ledger fields for an escalated walk: the reason when the pick landed on
 *  top, or which escalation fell back because top had no room. Empty otherwise. */
export function escalationLedger(walk: AgentWalk, pick: TierPick): { escalation?: Escalation['reason']; escalationDetail?: string; escalatedFellBack?: Escalation['reason'] } {
  if (!walk.escalated) return {};
  if (pick.tier === (walk.escalated.tier ?? 'top')) return { escalation: walk.escalated.reason, escalationDetail: walk.escalated.detail };
  return { escalatedFellBack: walk.escalated.reason };
}

/** The live limit switch over tier groups (`groups[i]` names the group of `cands[i]`): the
 *  first group, in order, where `limit` finds room; when none has any, `limit` over every
 *  candidate, flagged full. */
export function pickByTier<P extends { index: number; reason: string; full?: boolean }>(
  groups: readonly string[],
  cands: readonly Candidate[],
  limit: (list: readonly Candidate[]) => P | null
): (P & { full?: boolean }) | null {
  const left: string[] = [];
  for (const { group, idx } of groupsOf(groups)) {
    const p = limit(idx.map((i) => cands[i]));
    if (p && !p.full) return { ...p, index: idx[p.index], reason: [...left, `${groupLabel(group)}: ${p.reason}`].join('; ') };
    left.push(`${groupLabel(group)}: no entry has room`);
  }
  const p = limit(cands);
  return p && { ...p, full: true, reason: `every tier is full; ${p.reason}` };
}
