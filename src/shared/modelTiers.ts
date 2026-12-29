/**
 * Camp-wide model tiers (config.json `modelTiers`): one ordered list each for top, strong,
 * medium and light models, set by Lime. Each roster agent has a `tier` (the Boss:
 * config `godTier`) in place of its own model list; no agent sits on top. A card's
 * difficulty picks the tier a fresh session starts on; the walk then goes down the tiers,
 * and back up only as far as the agent's own tier. Escalations and art kinds can reach top.
 * Pure, so the Edit Agent modal shows the walk main applies.
 */
import { cleanModelList, entryLabel, parseModelEntry, resolveProvider, sameEntry, type AgentModelEntry } from './modelEntry';
import { modelStrength } from './modelStrength';
import type { Difficulty } from './difficulty';
import { agyOn, isSonnetOrBelow, sonnetRefusal, WRITING_ENTRY, type NoSonnetWork } from './noSonnet';
import { currentStep, type CurrentStep, type StepsCard } from './cardSteps';
import { applyReservations, describeReservation, isReservationActive, reservationCovers, type Reservation } from './reservations';
import { isArtWorkKind, type WorkKind } from './workKind';

export const TIERS = ['top', 'strong', 'medium', 'light'] as const;
export type Tier = typeof TIERS[number];
/** The tiers an agent can be placed on. */
export const AGENT_TIERS = ['strong', 'medium', 'light'] as const satisfies readonly Tier[];
export type AgentTier = typeof AGENT_TIERS[number];
export type ModelTiers = Record<Tier, AgentModelEntry[]>;
export const TIER_LABEL: Record<Tier, string> = { top: 'Top', strong: 'Strong', medium: 'Medium', light: 'Light' };

export function isTier(v: unknown): v is Tier {
  return typeof v === 'string' && (TIERS as readonly string[]).includes(v);
}

export function emptyTiers(): ModelTiers {
  return { top: [], strong: [], medium: [], light: [] };
}

const rank = (t: Tier): number => TIERS.indexOf(t);
const asAgentTier = (t: Tier): AgentTier => (t === 'top' ? 'strong' : t);

/** Process claim (test/process-claims.test.cjs): where an escalated card's next session starts (escalationTarget). */
export const ONE_TIER_UP_CLAIM = 'one tier above the model that failed (capped at top)';

/** Why a card's next fresh session starts higher, and on which tier. */
export interface Escalation {
  reason: 'send-back' | 'self';
  detail: string;
  /** The tier the next session starts on; absent on escalations stored before
   *  camp-escalate-one-tier, which start on top. */
  tier?: Tier;
  /** The model the failed round ran on. */
  from?: string;
  /** Card 596: no tier below this one is walked, not even as a fallback. */
  floor?: Tier;
}

/** The higher of two tiers. */
export const higherTier = (a: Tier, b: Tier): Tier => (rank(a) <= rank(b) ? a : b);
/** One tier up, capped at top. */
export const stepUp = (t: Tier): Tier => TIERS[Math.max(0, rank(t) - 1)];

/** Where an escalation moves a card: one tier above the model the failed round ran on,
 *  capped at top; top when that model is unknown. `to` names the tier's first model. */
export interface EscalationTarget { tier: Tier; from?: string; to: string }

export function escalationTarget(tiers: ModelTiers, failed: AgentModelEntry | undefined): EscalationTarget {
  const at = failed ? (tierOfEntry(tiers, failed) ?? defaultTierFor(failed.model)) : undefined;
  const tier: Tier = at ? stepUp(at) : 'top';
  const first = (tiers[tier] ?? [])[0];
  return { tier, ...(failed ? { from: failed.model ?? entryLabel(failed) } : {}), to: first ? (first.model ?? entryLabel(first)) : TIER_LABEL[tier] };
}

/** The card-notes line for an escalation. */
export function escalationLine(by: string, reason: string, target: EscalationTarget, onSendBack = false): string {
  return `escalated by ${by}${onSendBack ? ' on send-back' : ''}${target.from ? ` from ${target.from}` : ''} to ${target.to} (${TIER_LABEL[target.tier]}): ${reason}`;
}

/** A step escalates only through its card's `escalation` field: set by a rework sent
 *  with escalate:{reason} (source 'send-back') or by its assignee's task-patch `escalate`,
 *  on the step current then. It applies while that step is current, at any difficulty.
 *  The send-back count never escalates. */
export function cardEscalation(card: (StepsCard & { escalation?: unknown }) | null | undefined): Escalation | undefined {
  if (!card) return undefined;
  const e = card.escalation as { reason?: unknown; source?: unknown; tier?: unknown; from?: unknown; step?: unknown; floor?: unknown } | null | undefined;
  const why = e?.reason;
  if (typeof why !== 'string' || !why.trim()) return undefined;
  // An escalation applies to the step it was sent on only. One stored before steps existed
  // (no step) has expired: it never walks a card, and the next send-back or difficulty patch clears it.
  if (typeof e?.step !== 'number' || e.step !== currentStep(card).number) return undefined;
  return {
    reason: e?.source === 'send-back' ? 'send-back' : 'self', detail: why.trim(),
    ...(isTier(e?.tier) ? { tier: e.tier } : {}),
    ...(typeof e?.from === 'string' && e.from ? { from: e.from } : {}),
    ...(isTier(e?.floor) ? { floor: e.floor } : {})
  };
}

/** What a fresh session on `card` walks for: its current step, that step's difficulty
 *  (its own, else the card's) and the escalation on it. The one place a card's
 *  difficulty reaches the model pick. */
export function cardWalkFields(card: (StepsCard & { escalation?: unknown }) | null | undefined): { step: CurrentStep | null; difficulty?: Difficulty; escalation?: Escalation } {
  if (!card) return { step: null };
  const step = currentStep(card);
  const escalation = cardEscalation(card);
  return { step, ...(step.difficulty ? { difficulty: step.difficulty } : {}), ...(escalation ? { escalation } : {}) };
}

/** The tiers a fresh session tries, in order. Hard requires strong or above. A worker has no tier
 *  of its own (Lime 2026-12-04): its start is the difficulty alone, easy on light, normal or absent
 *  on medium, hard on strong, and it walks back up to strong when the lower tiers are full. Only the
 *  Boss (`isGod`) starts from its own tier (`godTier`) and never walks above it. After the start comes
 *  every tier below it, then the tiers above it, nearest first, up to the ceiling.
 *  An escalated card puts its escalation tier (top when unset) in front; an art kind
 *  (splat, visual-judgment, image-making) puts top in front; nothing else ever walks top.
 *  With artProvider set, resolveAgentWalk runs an art kind on that provider, then on artFallback, and that provider on art only.
 *  An engine set on an art card goes ahead of all of those, and an imageOnlyProviders entry walks for image-making alone. */
export function tierWalk(agentTier: Tier, difficulty?: Difficulty, escalation?: Escalation, kind?: WorkKind, isGod = false): Tier[] {
  const own: AgentTier = isGod ? asAgentTier(agentTier) : 'strong';
  const start: AgentTier = difficulty === 'hard' ? 'strong' : difficulty === 'easy' ? 'light' : isGod ? own : 'medium';
  const s = rank(start);
  const ceiling = Math.min(s, rank(own));
  const walk = [...TIERS.slice(s), ...TIERS.slice(ceiling, s).reverse()];
  const floor = escalation?.floor;
  // An escalation with a floor only keeps a tier: one below the step's own start does not pull the start down.
  const raised = escalation && !(floor && escalation.tier && rank(escalation.tier) > s) ? (escalation.tier ?? 'top') : undefined;
  const front: Tier | undefined = isArtWorkKind(kind) ? 'top' : raised;
  const order = (front ? [front, ...walk.filter((t) => t !== front)] : walk).filter((t) => atOrAbove(t, floor));
  return difficulty === 'hard' ? order.filter(aboveHardFloor) : order;
}

const atOrAbove = (tier: Tier, floor: Tier | undefined): boolean => !floor || rank(tier) <= rank(floor);
const aboveHardFloor = (tier: Tier): boolean => rank(tier) <= rank('strong');

export const HARD_MODEL_WAIT = 'Waiting for an eligible strong or top model for the hard step';
export const CARD_ENGINE_WAIT = 'Waiting for the engine set on its card';
/** A dormant agent's action line that says which model it waits for. */
export const isModelWait = (action: string | undefined): action is string => action === HARD_MODEL_WAIT || action === CARD_ENGINE_WAIT;

/** The stored tier lists as known entries. A model may sit in several tiers; a repeat
 *  inside one tier and anything malformed are dropped. */
export function parseModelTiers(raw: unknown): ModelTiers {
  const out = emptyTiers();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const t of TIERS) {
    for (const e of cleanModelList((raw as Record<string, unknown>)[t])) {
      if (out[t].some((s) => sameEntry(s, e))) continue;
      out[t].push(e);
    }
  }
  return out;
}

/** Whether tier lists may be saved: every entry valid, no model twice in one tier. */
export function validateModelTiers(raw: unknown): { ok: true; tiers: ModelTiers } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'modelTiers must be { top, strong, medium, light }' };
  const out = emptyTiers();
  const where: Array<{ entry: AgentModelEntry; tier: Tier }> = [];
  for (const t of TIERS) {
    const list = (raw as Record<string, unknown>)[t] ?? [];
    if (!Array.isArray(list)) return { ok: false, reason: `the ${t} tier must be a list` };
    for (const [i, item] of list.entries()) {
      const res = parseModelEntry(item);
      if (!res.ok) return { ok: false, reason: `${t} tier entry ${i + 1}: ${res.reason}` };
      if (where.some((w) => w.tier === t && sameEntry(w.entry, res.entry))) return { ok: false, reason: `${entryLabel(res.entry)} is listed twice in ${t}` };
      where.push({ entry: res.entry, tier: t });
      out[t].push(res.entry);
    }
  }
  return { ok: true, tiers: out };
}

export function tierOfEntry(tiers: ModelTiers, e: AgentModelEntry): Tier | undefined {
  return TIERS.find((t) => (tiers[t] ?? []).some((x) => sameEntry(x, e)));
}

/** Where a model goes when nobody placed it: by modelStrength, a neutral one in medium. */
export function defaultTierFor(model: string | undefined): AgentTier {
  const s = modelStrength(model);
  return s === 'neutral' ? 'medium' : s;
}

/** An agent's tier: the stored one, else the tier holding its current engine, else where
 *  that engine's model would go. Top reads as strong. */
export function agentTierOf(stored: unknown, tiers: ModelTiers, current: AgentModelEntry | undefined): AgentTier {
  if (isTier(stored)) return asAgentTier(stored);
  return asAgentTier((current && tierOfEntry(tiers, current)) ?? defaultTierFor(current?.model));
}

/** Stored modelTiers with an empty top list added, or null when there is nothing to
 *  write (no tiers yet, or top already there). */
export function withTopTier(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'top' in raw) return null;
  return { top: [], ...(raw as Record<string, unknown>) };
}

export interface WalkEntry {
  entry: AgentModelEntry;
  tier: Tier;
  /** A reservation keeps this entry for the card's kind, so it goes first. */
  preferred?: boolean;
  /** The art fallback: its own group, tried only when every entry before it is full. */
  fallback?: boolean;
  /** The writing model: its own group, so the balancer cannot trade it for a tier entry with more room. */
  writingModel?: boolean;
  /** The engine Lime set on an art card: its own group, tried before every other entry. */
  cardEngine?: boolean;
}

export interface AgentWalk {
  /** The work kind of the step this walk is for. */
  kind?: WorkKind;
  /** Effective difficulty of the step this walk is for. */
  difficulty?: Difficulty;
  /** The tiers walked, in order, after any widening. */
  tiers: Tier[];
  /** The sole Strong entry tried between Medium and Light on this walk, if configured. */
  mediumFallback?: AgentModelEntry;
  /** Index in `tiers` of the Strong step that holds only the Sol fallback (the other Strong step, later, holds the rest). */
  solAt?: number;
  walk: WalkEntry[];
  /** Entries the agent's placement rules out. */
  excluded: Array<{ entry: AgentModelEntry; tier: Tier; reason: string }>;
  /** One line per reservation that excluded or preferred something. */
  notes: string[];
  /** Active reservations that keep their engine from this card's kind; a pin on one is refused. */
  reservedAway: Reservation[];
  /** Set when reservations left nothing to run. */
  blocked?: string;
  /** The model this writing walk starts on; absent while agy is off. */
  writingEntry?: AgentModelEntry;
  /** Set on game design and writing: no Sonnet entry, and nothing at or below Sonnet's tier. */
  noSonnet?: NoSonnetWork;
  /** imageOnlyProviders this walk's work never runs on. Absent on the Boss's walk: that model is Lime's own choice. */
  imageOnly?: string[];
  /** The kind has runnable reserved engines: the walk holds only those, and a full one waits (no Claude or other fallback). */
  reservedOnly?: boolean;
  /** Set when nothing on the walk could run the Boss and further tiers were added; a worker's walk already covers every tier. */
  widened?: string;
  /** The escalation applied to this walk. */
  escalated?: Escalation;
}

export interface WalkInput {
  tiers: ModelTiers;
  agentTier: Tier;
  isGod?: boolean;
  difficulty?: Difficulty;
  /** The current step's escalation (cardEscalation). */
  escalation?: Escalation;
  nowMs: number;
  reservations?: readonly Reservation[];
  kind?: WorkKind;
  /** noSonnetWork of the step, its project and the agent's role. Required, so no caller can leave it out. */
  noSonnet: NoSonnetWork | undefined;
  /** Why this agent cannot run an entry, or null when it can. */
  exclusion?: (e: AgentModelEntry) => string | null;
  /** Art kinds run on this provider, and it runs art kinds only (config artProvider, Lime 2026-12-11). */
  artProvider?: string;
  /** With artProvider set, where an art kind goes when that provider has no room (config artFallback, Lime 2026-12-22). */
  artFallback?: AgentModelEntry;
  /** Providers that run image-making and nothing else (config imageOnlyProviders, Lime 2026-12-22). */
  imageOnlyProviders?: readonly string[];
  /** The engine Lime set on the card. An art kind tries it first, whatever artProvider and the tier lists hold. */
  cardEngine?: AgentModelEntry | null;
}

export const DEFAULT_IMAGE_ONLY_PROVIDERS: readonly string[] = ['antigravity'];

/** Config imageOnlyProviders as provider ids. Absent or null is no limit. A value or name that does not
 *  parse adds the default back, so a typo never opens other work to it. */
export function parseImageOnlyProviders(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return [...DEFAULT_IMAGE_ONLY_PROVIDERS];
  const ids = raw.map(resolveProvider);
  const known = ids.filter((p): p is NonNullable<typeof p> => p !== null);
  return [...new Set<string>([...known, ...(known.length < ids.length ? DEFAULT_IMAGE_ONLY_PROVIDERS : [])])];
}

/** Why an image-only provider may not run work of `kind`, or null when it may. artProvider runs every art kind, so it is never image-only. */
export function imageOnlyRefusal(provider: string, kind: WorkKind | undefined, s: Pick<WalkInput, 'imageOnlyProviders' | 'artProvider'>): string | null {
  if (kind === 'image-making' || provider === s.artProvider || !s.imageOnlyProviders?.includes(provider)) return null;
  return `${provider} is set to image-making work only`;
}

/** The art settings of a config, as resolveAgentWalk takes them. An absent or malformed artFallback is Fable; null turns it off. */
/** Why the walk's work never runs on `e`, or null: a pin, a card engine and a limit target are held to it too. */
export const imageOnlyAway = (walk: Pick<AgentWalk, 'imageOnly'>, e: { provider: string }): string | null =>
  walk.imageOnly?.includes(e.provider) ? `${e.provider} is set to image-making work only` : null;
export function artWalkSettings(cfg: { artProvider?: string | null; artFallback?: unknown; imageOnlyProviders?: unknown }): Pick<WalkInput, 'artProvider' | 'artFallback' | 'imageOnlyProviders'> {
  const imageOnlyProviders = parseImageOnlyProviders(cfg.imageOnlyProviders);
  const imageOnly = imageOnlyProviders.length ? { imageOnlyProviders } : {};
  if (!cfg.artProvider) return imageOnly;
  if (cfg.artFallback === null) return { artProvider: cfg.artProvider, ...imageOnly };
  return { artProvider: cfg.artProvider, artFallback: cleanModelList([cfg.artFallback])[0] ?? FABLE_ENTRY, ...imageOnly };
}

/** Whether a step of this kind may ever run on a Claude engine: image-making may not, so it waits for its reserved engines. */
export function kindMayUseClaude(kind: WorkKind | undefined): boolean {
  return kind !== 'image-making';
}

/** Whether a Claude fallback may be added after this walk: not for image-making, and not when the kind's reserved engines are all it may use. */
export function walkMayFallToClaude(walk: Pick<AgentWalk, 'kind' | 'reservedOnly' | 'noSonnet'> | null | undefined): boolean {
  // A no-Sonnet walk already holds every Claude entry it may use.
  return kindMayUseClaude(walk?.kind) && !walk?.reservedOnly && !walk?.noSonnet;
}

/** The lowest tier no-Sonnet work may run on: the one above Sonnet's, and never below strong. */
export function noSonnetFloor(tiers: ModelTiers): Tier {
  const sonnet = TIERS.findIndex((t) => (tiers[t] ?? []).some((e) => isSonnetOrBelow(e)));
  const at = sonnet < 0 ? rank('medium') : Math.min(sonnet, rank('medium'));
  return TIERS[Math.max(0, at - 1)];
}

/** What a launch that resolved to Sonnet runs instead: the same engine on the next tier up
 *  (antigravity: the writing model, while agy is on). Null when no tier above holds one. */
export function liftOffSonnet(tiers: ModelTiers, entry: AgentModelEntry): AgentModelEntry | null {
  if (!isSonnetOrBelow(entry)) return entry;
  if (entry.provider === 'antigravity' && agyOn(tiers)) return WRITING_ENTRY;
  for (let i = rank(noSonnetFloor(tiers)); i >= 0; i--) {
    const up = (tiers[TIERS[i]] ?? []).find((e) => e.provider === entry.provider && !isSonnetOrBelow(e));
    if (up) return up;
  }
  return null;
}

/** The agent's ordered entries for a fresh start: the tier walk, minus what its placement
 *  rules out, widened to the remaining tiers when that leaves nothing, then reservations
 *  applied over the walk (entries reserved for the card's kind first, from any tier). */
export function resolveAgentWalk(given: WalkInput): AgentWalk {
  // The Boss holds cards it does not work, so a card's kind never shapes its walk.
  const input: WalkInput = given.isGod ? { ...given, kind: undefined, noSonnet: undefined, cardEngine: undefined } : given;
  const noSonnet = input.noSonnet;
  const lowest = noSonnet ? rank(noSonnetFloor(input.tiers)) : TIERS.length - 1;
  const art = isArtWorkKind(input.kind);
  const pin = input.artProvider;
  const imageOnly = (e: AgentModelEntry): string | null => imageOnlyRefusal(e.provider, input.kind, input);
  const barred = given.isGod ? [] : (input.imageOnlyProviders ?? []).filter((p) => imageOnlyRefusal(p, input.kind, input));
  const kindRule = (e: AgentModelEntry): string | null => {
    const refusal = imageOnly(e);
    // An image-only provider makes images beside artProvider, so on image-making the artProvider pin does not rule it out.
    if (refusal || (input.kind === 'image-making' && input.imageOnlyProviders?.includes(e.provider))) return refusal;
    return !pin || art === (e.provider === pin) ? null : art ? `${input.kind} work runs on ${pin} only` : `${pin} runs art work only`;
  };
  const sonnetRule = (e: AgentModelEntry): string | null => (noSonnet && isSonnetOrBelow(e) ? sonnetRefusal(noSonnet) : null);
  const exclusionOf = (e: AgentModelEntry): string | null => sonnetRule(e) ?? kindRule(e) ?? input.exclusion?.(e) ?? null;
  const order = tierWalk(input.agentTier, input.difficulty, input.escalation, input.kind, !!input.isGod).filter((t) => rank(t) <= lowest);
  const hard = input.difficulty === 'hard';
  const escalated = input.escalation;
  const excluded: AgentWalk['excluded'] = [];
  const runnable = (tier: Tier, entries = input.tiers[tier] ?? []): WalkEntry[] => entries.flatMap((entry) => {
    const why = exclusionOf(entry) ?? null;
    if (why) { excluded.push({ entry, tier, reason: why }); return []; }
    return [{ entry, tier }];
  });
  let walked = [...order];
  let kept = order.flatMap((tier) => runnable(tier));
  let widened: string | undefined;
  let mediumFallback: AgentModelEntry | undefined;
  let solAt: number | undefined;
  const rest: Tier[] = noSonnet ? (order.includes('top') ? [] : ['top']) : hard || !input.isGod ? [] : [...AGENT_TIERS].reverse().filter((t) => !order.includes(t));
  if (!kept.length && rest.length) {
    kept = rest.flatMap((tier) => runnable(tier));
    walked = [...order, ...rest];
    widened = `nothing in tier ${order.join(', ')} can run this agent; widened to ${rest.join(', ')}`;
  } else if (!input.isGod && input.difficulty !== 'easy' && order[0] === 'medium') {
    const sol = input.tiers.strong?.find((entry) => entry.provider === 'codex' && entry.model === 'gpt-6.2-sol');
    // Only a Sol that survives the agent's exclusions gets its own step.
    if (sol && !exclusionOf(sol)) {
      mediumFallback = sol;
      // Sol sits right after medium, ahead of light; a worker's later strong step must not list it twice.
      walked.splice(1, 0, 'strong');
      solAt = 1;
      kept = kept.filter((w) => !(w.tier === 'strong' && w.entry.provider === mediumFallback!.provider && w.entry.model === mediumFallback!.model));
      const afterMedium = kept.filter((entry) => entry.tier === 'medium').length;
      kept.splice(afterMedium, 0, ...runnable('strong', [mediumFallback]));
    }
  }

  // A model listed in two tiers runs once, at its first place on the walk.
  kept = kept.filter((w, i) => kept.findIndex((x) => sameEntry(x.entry, w.entry)) === i);

  const reservations = input.reservations ?? [];
  const nowMs = input.nowMs;
  const onWalk = applyReservations(kept, reservations, input.kind, nowMs, (w) => w.entry);
  if (mediumFallback && !onWalk.list.some((w) => sameEntry(w.entry, mediumFallback!))) {
    // A reservation took Sol off the walk: its step goes too.
    walked.splice(solAt!, 1);
    solAt = undefined;
    mediumFallback = undefined;
  }
  const active = reservations.filter((r) => isReservationActive(r, nowMs));
  const coveredForKind = (e: AgentModelEntry) => input.kind !== undefined && active.some((r) => reservationCovers(r, e));
  const everywhere = applyReservations(
    TIERS.filter((tier) => (!hard || aboveHardFloor(tier)) && atOrAbove(tier, escalated?.floor) && rank(tier) <= lowest)
      .flatMap((tier) => (input.tiers[tier] ?? []).filter((entry) => !exclusionOf(entry)).map((entry) => ({ entry, tier }))),
    reservations, input.kind, nowMs, (w) => w.entry
  );
  const preferred = everywhere.list.filter((w) => coveredForKind(w.entry)).map((w) => ({ ...w, preferred: true }));
  const ordered = [...preferred, ...onWalk.list.filter((w) => !preferred.some((p) => sameEntry(p.entry, w.entry)))];
  // Image-making is made by a non-Claude generator (Lime 2026-11-28): a full Codex waits instead of handing the step to Claude.
  // Barring Claude only makes sense while a non-Claude engine could still run the step; when the jail or pin leaves none, Claude stays so the card is not stranded.
  const claudeBarred = input.kind !== undefined && !kindMayUseClaude(input.kind) && ordered.some((w) => w.entry.provider !== 'claude');
  // A kind with runnable reserved engines never leaves them: a full one waits for its reset.
  const reservedOnly = preferred.length > 0;
  const walk: WalkEntry[] = reservedOnly ? preferred : claudeBarred ? ordered.filter((w) => w.entry.provider !== 'claude') : [...ordered];
  const fallback = pin && art && !reservedOnly ? input.artFallback : undefined;
  if (fallback && (fallback.provider !== 'claude' || kindMayUseClaude(input.kind)) && !walk.some((w) => sameEntry(w.entry, fallback))) {
    const why = sonnetRule(fallback) ?? imageOnly(fallback) ?? input.exclusion?.(fallback) ?? null;
    const tier = tierOfEntry(input.tiers, fallback) ?? 'top';
    for (let i = excluded.length - 1; i >= 0; i--) if (sameEntry(excluded[i].entry, fallback)) excluded.splice(i, 1);
    if (why) excluded.push({ entry: fallback, tier, reason: why });
    else walk.push({ entry: fallback, tier, fallback: true });
  }
  // While agy is on, writing starts on the writing model; the tiers above Sonnet's are where it goes when that
  // has no room. With agy off they are simply where it starts.
  const writingEntry = noSonnet === 'writing' && agyOn(input.tiers) ? WRITING_ENTRY : undefined;
  if (writingEntry && !reservedOnly) {
    const first: WalkEntry = { entry: WRITING_ENTRY, tier: TIERS[lowest], writingModel: true };
    const why = exclusionOf(WRITING_ENTRY);
    const at = walk.findIndex((w) => sameEntry(w.entry, WRITING_ENTRY));
    if (at >= 0) walk.splice(at, 1);
    if (why) excluded.push({ entry: WRITING_ENTRY, tier: first.tier, reason: why });
    else walk.unshift(...applyReservations([first], reservations, input.kind, nowMs, (w) => w.entry).list);
  }
  const engine = art && input.cardEngine?.model ? input.cardEngine : undefined;
  if (engine) {
    const at = walk.findIndex((w) => sameEntry(w.entry, engine));
    const tier = walk[at]?.tier ?? tierOfEntry(input.tiers, engine) ?? 'top';
    // The tier lists' own entry carries the usage cap Lime set there.
    const entry = walk[at]?.entry ?? TIERS.flatMap((x) => input.tiers[x] ?? []).find((x) => sameEntry(x, engine)) ?? engine;
    const reserved = active.find((r) => reservationCovers(r, engine) && !(input.kind && r.kinds.includes(input.kind)));
    const why = sonnetRule(engine) ?? imageOnly(engine) ?? input.exclusion?.(engine) ?? (reserved ? describeReservation(reserved) : null);
    for (let i = excluded.length - 1; i >= 0; i--) if (sameEntry(excluded[i].entry, engine)) excluded.splice(i, 1);
    if (at >= 0) walk.splice(at, 1);
    if (why) excluded.push({ entry, tier, reason: why });
    else walk.unshift({ entry, tier, cardEngine: true });
  }
  const kindLimits = [
    ...(pin ? [`art runs on ${pin} only and ${pin} runs art only`] : []),
    ...(input.imageOnlyProviders?.length ? [`${input.imageOnlyProviders.join(', ')} set to image-making only`] : [])
  ].join('; ');
  const kindBlocked = !walk.length && excluded.some((x) => kindRule(x.entry) !== null)
    ? `nothing this agent can run is allowed for ${art ? input.kind : 'non-art'} work: ${kindLimits}`
    : undefined;
  const notes = [...new Set([...onWalk.notes, ...everywhere.notes.filter((n) => / preferred for /.test(n)),
    ...((claudeBarred || reservedOnly) && walk.length < ordered.length ? [`kind ${input.kind}: only its reserved engines are on the walk; a full engine waits`] : [])])];
  return {
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.difficulty ? { difficulty: input.difficulty } : {}),
    tiers: walked,
    ...(mediumFallback ? { mediumFallback } : {}),
    ...(solAt !== undefined ? { solAt } : {}),
    walk,
    ...(reservedOnly ? { reservedOnly } : {}),
    excluded,
    notes,
    reservedAway: active.filter((r) => input.kind === undefined || !r.kinds.includes(input.kind)),
    ...(kindBlocked ? { blocked: kindBlocked } : !walk.length && onWalk.blocked ? { blocked: onWalk.blocked } : {}),
    ...(widened ? { widened } : {}),
    ...(escalated ? { escalated } : {}),
    ...(noSonnet ? { noSonnet } : {}),
    ...(barred.length ? { imageOnly: barred } : {}),
    ...(writingEntry ? { writingEntry } : {})
  };
}

/** Placed on the top tier by the migration (Lime 2026-11-21). */
export const FABLE_ENTRY: AgentModelEntry = { provider: 'claude', model: 'claude-fable-5-2' };

export interface MigrationAgent {
  id: string;
  archived?: boolean;
  provider: AgentModelEntry['provider'];
  model?: string;
  models?: unknown;
}

export interface TierMigration {
  tiers: ModelTiers;
  agentTiers: Record<string, AgentTier>;
  godTier?: AgentTier;
}

/** Whether config.json still needs its one-shot move from per-agent ladders to tiers. */
export function needsTierMigration(cfg: { modelTiers?: unknown } | null | undefined): boolean {
  const t = cfg?.modelTiers;
  return !t || typeof t !== 'object' || Array.isArray(t);
}

/**
 * Tier lists from the camp's per-agent ladders: the union of every live agent's ladder,
 * the Boss's, and each one's current engine, placed by modelStrength. Inside a tier the
 * order is the best position any ladder gave the model, then how many ladders list it,
 * then first seen; two caps on one model keep the lower. Fable 5.2 goes on top, alone
 * unless top already holds more. Each agent takes the stronger of its first entry's tier and its current
 * engine's tier, so its current engine stays on its own normal-card walk.
 */
export function planTierMigration(input: { god?: Omit<MigrationAgent, 'id'>; agents: readonly MigrationAgent[] }): TierMigration {
  interface Stat { entry: AgentModelEntry; best: number; count: number; seen: number; cap?: number }
  const stats: Stat[] = [];
  const note = (e: AgentModelEntry, pos: number, counts: boolean): void => {
    let s = stats.find((x) => sameEntry(x.entry, e));
    if (!s) {
      s = { entry: { provider: e.provider, ...(e.model ? { model: e.model } : {}) }, best: pos, count: 0, seen: stats.length };
      stats.push(s);
    }
    s.best = Math.min(s.best, pos);
    if (counts) s.count++;
    if (e.maxPercent !== undefined) s.cap = s.cap === undefined ? e.maxPercent : Math.min(s.cap, e.maxPercent);
  };
  const members = [
    ...(input.god ? [{ ...input.god, id: '' }] : []),
    ...input.agents.filter((a) => !a.archived)
  ];
  const current = (a: Omit<MigrationAgent, 'id'>): AgentModelEntry => ({ provider: a.provider, ...(a.model ? { model: a.model } : {}) });
  for (const a of members) {
    const ladder = cleanModelList(a.models);
    ladder.forEach((e, i) => note(e, i, true));
    const cur = current(a);
    if (!ladder.some((e) => sameEntry(e, cur))) note(cur, ladder.length, !ladder.length);
  }

  const tiers = emptyTiers();
  for (const t of TIERS) {
    tiers[t] = stats
      .filter((s) => defaultTierFor(s.entry.model) === t)
      .sort((a, b) => a.best - b.best || b.count - a.count || a.seen - b.seen)
      .map((s) => (s.cap !== undefined ? { ...s.entry, maxPercent: s.cap } : s.entry));
  }
  for (const t of AGENT_TIERS) tiers[t] = tiers[t].filter((e) => !sameEntry(e, FABLE_ENTRY));
  if (!tiers.top.some((e) => sameEntry(e, FABLE_ENTRY))) tiers.top.unshift({ ...FABLE_ENTRY });

  const tierFor = (a: Omit<MigrationAgent, 'id'>): AgentTier => {
    const cur = asAgentTier(tierOfEntry(tiers, current(a)) ?? defaultTierFor(a.model));
    const first = cleanModelList(a.models)[0];
    const lead = first ? asAgentTier(tierOfEntry(tiers, first) ?? cur) : cur;
    return rank(cur) < rank(lead) ? cur : lead;
  };
  const agentTiers: Record<string, AgentTier> = {};
  for (const a of input.agents) if (!a.archived) agentTiers[a.id] = tierFor(a);
  return { tiers, agentTiers, ...(input.god ? { godTier: tierFor(input.god) } : {}) };
}

/** The name of the walk's `i`th tier step; the Sol-only Strong step reads "Strong (Sol fallback)" so it is not mistaken for the later Strong step. */
export function walkStepLabel(walk: Pick<AgentWalk, 'tiers' | 'solAt'>, i: number): string {
  return TIER_LABEL[walk.tiers[i]] + (walk.solAt === i ? ' (Sol fallback)' : '');
}
