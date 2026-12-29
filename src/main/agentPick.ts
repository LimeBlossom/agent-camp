/**
 * A persistent agent's fresh-start engine pick, walked for its next card's current step
 * (shared/cardSteps.ts) rather than the card's single kind. One pick holds across card
 * hops: a card close and the fresh start after it keep the last pick while the step kind and difficulty,
 * the walk and the engine the agent runs are unchanged and the entry is still usable,
 * so hopping between cards cannot walk onto a reserved engine again and again. The memo
 * goes when the agent idles (forget). A pin that would apply always wins over the memo.
 * Pure over `AgentPickDeps`; main/index.ts wires it to engine:chooseForAgent.
 */
import { isLocalModel } from './localEngine';
import { currentStep, stepLabel, type CurrentStep, type StepsCard } from '../shared/cardSteps';
import { entryLabel, parseModelEntry, sameEntry, type AgentModelEntry } from '../shared/modelEntry';
import { imageOnlyAway, walkMayFallToClaude, type AgentWalk } from '../shared/modelTiers';
import { describeReservation, reservationCovers } from '../shared/reservations';
import { isSonnetOrBelow, type NoSonnetWork } from '../shared/noSonnet';
import { balanceEngines, type Candidate, type EngineReadings, type EngineThresholds } from './engineChoice';
import type { ModelTiers } from '../shared/modelTiers';
import type { PinSource } from './modelSwitch';
import { buildModelPick } from './modelPick';
import { cardEngineIneligible, cardEngineNote, escalationLedger, hardStepEntry, hardStepEntryHasRoom, pickAgentEntry, pinOutrankedBy, type TierPick } from './tierPick';

export interface AgentPickRequest {
  agentId: string;
  isGod: boolean;
  /** The engine the agent last ran on. */
  current?: AgentModelEntry;
  /** False to skip the boss mail for an ignored agent pin (a silent pick, e.g. the agent-sdk wake). A card's own engine is reported either way. Default true. */
  report?: boolean;
  /** The agent has a live session now: a pick that differs from it is decided once and applies at its next fresh start (card 1919). */
  live?: boolean;
  /** The card this start works, when the caller already chose it (a headless wake's lead card); absent, nextCard decides. */
  card?: PickCard;
}

export interface PickCard extends StepsCard { id?: string; sendBacks?: number; engine?: string }

export interface AgentPickDeps {
  now(): number;
  /** The card the fresh start works on first. */
  nextCard(agentId: string): PickCard | undefined;
  /** Why an entry may not run for this agent at all (the Boss never runs on Fable); null when it may. */
  exclusion?(agentId: string, e: AgentModelEntry): string | null;
  walk(agentId: string, step: CurrentStep | null, card: PickCard | undefined, req: AgentPickRequest): AgentWalk;
  /** The agent's usable pin; called once per choose, since it consumes one-shot pins. */
  pin(agentId: string): { entry: AgentModelEntry; source: PinSource } | null;
  /** The entry is not refused, spent or ruled out for the agent. */
  usable(agentId: string, e: AgentModelEntry): boolean;
  readings(): EngineReadings;
  candidateOf(agentId: string, e: AgentModelEntry): Candidate;
  thresholds?(): Partial<EngineThresholds> | undefined;
  /** Claude entries the agent may fall back to when its walk has no room (see claudeFallback). */
  fallback?(agentId: string): AgentModelEntry[];
  /** Where a limit switch just sent the agent; it stands when the follow-up pick is a wait. */
  limitTarget?(agentId: string): AgentModelEntry | null;
  ledger(row: Record<string, unknown>): void;
  /** The compact `model-pick` event for log.jsonl; one per fresh pick, none for a kept one. */
  log?(row: Record<string, unknown>): void;
  /** Tell the Boss the same differing pick has repeated with no switch (a silent loop); once per run of repeats. */
  reportSwitchLoop?(agentId: string, text: string): void;
  /** The card clone refusal that last stopped this agent's fresh start on this card, if any: the real cause of a pick that never spawns. */
  cloneRefusal?(agentId: string, cardId: string): { error: string; kind: string } | null;
  /** Write a line on a card: a writing step that could not start on the writing model. */
  noteCard?(cardId: string, note: string): void;
  /** Tell the Boss an agent's pin or a card's engine was set aside for this step, and why. */
  reportPin(agentId: string, text: string): void;
  /** Extra fields for the ledger row. */
  ledgerExtras?(agentId: string, entry: AgentModelEntry | null, walk: AgentWalk): Record<string, unknown>;
  /** A credits-only agent's one engine (main/creditsOnly.ts); its pins and tiers are not read. */
  fixedEntry?(agentId: string): AgentModelEntry | null;
}

export interface AgentPickResult {
  entry: AgentModelEntry | null;
  quotaBlocked: boolean;
  reason: string;
  excluded: Array<{ entry: AgentModelEntry; reason: string }>;
  walk: AgentWalk;
  kept: boolean;
  /** The pick is a wait for the engine set on the card. */
  cardEngineWait?: boolean;
}

interface Memo { entry: AgentModelEntry; kind?: string; difficulty?: string; walkKey: string; cardId?: string; cardEngine?: string }

/** Claude entries from every tier, cheapest tier first, each once: where a pick lands when
 *  nothing on the agent's own walk has room. */
export function claudeFallback(tiers: ModelTiers, isGod = false): AgentModelEntry[] {
  const out: AgentModelEntry[] = [];
  const cheapestFirst = ['light', 'medium', 'strong', 'top'] as const;
  // The Boss takes the strongest Claude model it may run.
  for (const t of isGod ? [...cheapestFirst].reverse() : cheapestFirst) {
    for (const e of tiers[t] ?? []) if (e.provider === 'claude' && !out.some((o) => sameEntry(o, e))) out.push(e);
  }
  return out;
}

/** Identical differing picks in a row (no switch between them) that make a loop. */
export const SWITCH_LOOP_PICKS = 3;

const isLocalEntry = (e: AgentModelEntry): boolean => e.provider === 'claude' && isLocalModel(e.model);

const walkKey = (w: AgentWalk): string =>
  `${w.walk.map((x) => `${entryLabel(x.entry)}@${x.tier}${x.preferred ? '*' : ''}${x.entry.maxPercent ?? ''}`).join(',')}|${w.blocked ?? ''}`;

const stepFields = (s: CurrentStep | null) => (s ? { number: s.number, total: s.total, title: s.title, ...(s.kind ? { kind: s.kind } : {}), ...(s.difficulty ? { difficulty: s.difficulty } : {}) } : undefined);

export function createAgentPicker(deps: AgentPickDeps) {
  const memos = new Map<string, Memo>();
  const reported = new Set<string>();
  // The empty-walk error last written per agent; cleared by a successful pick, so a later empty walk reports again.
  const emptyWalkReported = new Map<string, string>();
  // Per agent: the last differing pick and how many times in a row it came back with the session still on `previous`.
  const switchRuns = new Map<string, { key: string; count: number; reported: boolean }>();
  // Per agent with a live session: the change already decided for its step, so the pass does not re-pick it (card 1919).
  const deferredPicks = new Map<string, string>();

  function noteSwitchLoop(agentId: string, base: Record<string, unknown>, chosen: AgentModelEntry | null, current: AgentModelEntry | undefined): void {
    if (!chosen || !current || sameEntry(chosen, current)) { switchRuns.delete(agentId); return; }
    const key = `${entryLabel(current)}>${entryLabel(chosen)}|${base.card ?? ''}`;
    const run = switchRuns.get(agentId);
    const next = run && run.key === key ? { ...run, count: run.count + 1 } : { key, count: 1, reported: false };
    switchRuns.set(agentId, next);
    if (next.count < SWITCH_LOOP_PICKS || next.reported) return;
    next.reported = true;
    const error = `${agentId} was picked onto ${entryLabel(chosen)} ${next.count} times in a row but its session is still on ${entryLabel(current)}: the switch is not happening`;
    const refusal = typeof base.card === 'string' ? deps.cloneRefusal?.(agentId, base.card) : null;
    if (refusal) {
      // The picks never spawned because the card clone was refused: a restart cannot fix that, so name the refusal.
      const cause = `${agentId} cannot start card ${String(base.card)}: its card clone was refused (${refusal.kind}): ${refusal.error}. The model pick is not the problem and a restart will not help; free or resolve that branch holder.`;
      deps.ledger({ kind: 'agent-pick-error', ...base, error: cause, cloneRefused: true });
      deps.reportSwitchLoop?.(agentId, cause);
      return;
    }
    deps.ledger({ kind: 'agent-pick-error', ...base, error });
    deps.reportSwitchLoop?.(agentId, `${error}. Its fresh start is not taking the pick; restart the agent or check why the spawn is refused.`);
  }

  function reportEscalatedPin(agentId: string, pin: { entry: AgentModelEntry; source: PinSource }, tier: string, pick: TierPick, step: CurrentStep | null, cardId?: string): void {
    const key = `${agentId}|escalated|${cardId ?? ''}|${step?.number ?? step?.kind ?? ''}`;
    if (reported.has(key)) return;
    reported.add(key);
    deps.reportPin(agentId, `${cardId ?? 'its card'} on ${agentId} is escalated to ${tier} and its ${pin.source} pin to ${entryLabel(pin.entry)} was set aside, but ${tier} could not be used (${pick.reason}); it started on ${pick.entry ? entryLabel(pick.entry) : 'no engine'} instead. The pin is left in place.`);
  }

  function reportIgnoredPin(agentId: string, pin: { entry: AgentModelEntry; source: PinSource }, walk: AgentWalk, step: CurrentStep | null, cardId?: string): void {
    const r = walk.reservedAway.find((res) => reservationCovers(res, pin.entry));
    if (!r) return;
    const key = `${agentId}|${entryLabel(pin.entry)}|${step?.kind ?? ''}`;
    if (reported.has(key)) return;
    reported.add(key);
    const where = step ? `${cardId ?? 'its card'} is on ${stepLabel(step)}` : 'it has no open card';
    deps.reportPin(agentId, `${agentId}'s ${pin.source} pin to ${entryLabel(pin.entry)} was ignored at its fresh start: ${where}, and ${describeReservation(r)}. The pin is left in place and applies again on a step of a reserved kind; clearing it is Lime's call.`);
  }

  /** Once per card, engine and reason, so steps that refuse the pin alike send one mail. */
  function reportIneligibleCardEngine(agentId: string, engine: AgentModelEntry, why: string, pick: TierPick, step: CurrentStep | null, cardId?: string): void {
    const key = `card-engine|${cardId ?? agentId}|${entryLabel(engine)}|${why}`;
    if (reported.has(key)) return;
    reported.add(key);
    const outcome = pick.entry ? `picked ${entryLabel(pick.entry)} instead` : 'has no model to start on and waits';
    deps.reportPin(agentId, `${cardId ?? 'its card'} is pinned to ${entryLabel(engine)}, but ${agentId} cannot use it on ${step ? stepLabel(step) : 'the current step'}: ${why}. ${agentId} ${outcome}. The pin stays on the card and applies again on a step that allows it.`);
  }

  /** The first Claude fallback entry with room, as a pick; null when none has. */
  function claudeRoom(agentId: string, pick: TierPick, walk: AgentWalk, candidateOf: (e: AgentModelEntry) => Candidate): TierPick | null {
    const list = (deps.fallback?.(agentId) ?? []).filter((e) => !imageOnlyAway(walk, e) && !walk.reservedAway.some((r) => reservationCovers(r, e)));
    const cands = list.map(candidateOf);
    const p = cands.length ? balanceEngines(cands, deps.readings(), deps.now(), { thresholds: deps.thresholds?.() }) : null;
    return p && !p.full ? { entry: list[p.index], index: -1, quotaBlocked: false, reason: `${pick.reason}; fell back to Claude: ${p.reason}` } : null;
  }

  /** A wait with Claude under its threshold is not a wait: take a Claude entry, else the limit-switch target. */
  function waitFallback(agentId: string, pick: TierPick, walk: AgentWalk, candidateOf: (e: AgentModelEntry) => Candidate): TierPick {
    const claude = claudeRoom(agentId, pick, walk, candidateOf);
    if (claude) return claude;
    const target = deps.limitTarget?.(agentId);
    if (target && !imageOnlyAway(walk, target) && !(walk.noSonnet && isSonnetOrBelow(target)) && deps.usable(agentId, target)) {
      return { entry: target, index: -1, quotaBlocked: false, reason: `${pick.reason}; kept the limit-switch target ${entryLabel(target)}` };
    }
    return pick;
  }

  function choose(req: AgentPickRequest): AgentPickResult {
    const { agentId, isGod, current } = req;
    if (!req.live) deferredPicks.delete(agentId);
    const card = req.card ?? deps.nextCard(agentId);
    const step = card ? currentStep(card) : null;
    const label = step ? stepLabel(step) : 'no open card';
    const walk = deps.walk(agentId, step, card, req);
    const fixedRaw = deps.fixedEntry?.(agentId) ?? null;
    // A credits-only engine the agent may not run on at all (the Boss on Fable) is not kept: the walk picks instead.
    const fixed = fixedRaw && !deps.exclusion?.(agentId, fixedRaw) ? fixedRaw : null;
    if (fixed) {
      const excludedFixed = walk.excluded.map((x) => ({ entry: x.entry, reason: x.reason }));
      const reason = `${label}; credits-only: kept on ${entryLabel(fixed)}`;
      deps.ledger({
        kind: 'agent-pick', agentId, ...(card?.id ? { card: card.id } : {}), ...(step ? { step: stepFields(step) } : {}),
        chosen: entryLabel(fixed), previous: current ? entryLabel(current) : undefined,
        changed: !!current && !sameEntry(fixed, current), reason
      });
      return { entry: fixed, quotaBlocked: false, reason, excluded: excludedFixed, walk, kept: false };
    }
    const pin = deps.pin(agentId);
    const pinAway = !!pin && walk.reservedAway.some((r) => reservationCovers(r, pin.entry));
    if (pin && pinAway && req.report !== false) reportIgnoredPin(agentId, pin, walk, step, card?.id);
    const excluded = walk.excluded.map((x) => ({ entry: x.entry, reason: x.reason }));
    const base = { agentId, ...(card?.id ? { card: card.id } : {}), ...(step ? { step: stepFields(step) } : {}) };
    const key = walkKey(walk);
    // An entry ruled out for the agent (refused, spent) is skipped even with no usage reading.
    const candidateOf = (e: AgentModelEntry): Candidate => {
      const c = deps.candidateOf(agentId, e);
      return deps.usable(agentId, e) ? c : { ...c, blocked: true };
    };
    const readings = deps.readings();
    const hard = walk.difficulty === 'hard';
    const pinApplies = pin && !pinAway && !imageOnlyAway(walk, pin.entry) && (!hard || !!hardStepEntry(walk, pin.entry));
    const cardEngineParsed = !isGod && typeof card?.engine === 'string' && card.engine.trim() ? parseModelEntry(card.engine) : null;
    const cardEngine = cardEngineParsed?.ok ? cardEngineParsed.entry : null;
    const cardEngineLabel = cardEngine ? entryLabel(cardEngine) : undefined;

    const memo = isGod ? undefined : memos.get(agentId);
    const hardMemo = hard && memo ? hardStepEntry(walk, memo.entry) : undefined;
    if (memo && !pinApplies && (walkMayFallToClaude(walk) || memo.entry.provider !== 'claude' || walk.walk.some((w) => sameEntry(w.entry, memo.entry))) && memo.cardEngine === cardEngineLabel && (!cardEngine || memo.cardId === card?.id) && memo.kind === step?.kind && memo.difficulty === step?.difficulty && memo.walkKey === key
      && !!current && sameEntry(memo.entry, current)
      && (hard ? !!hardMemo && hardStepEntryHasRoom({ candidateOf, readings }, hardMemo) : deps.usable(agentId, memo.entry))) {
      const reason = `${label}; kept this session's pick from ${memo.cardId ?? 'its first start'}`;
      emptyWalkReported.delete(agentId);
      switchRuns.delete(agentId);
      deps.ledger({ kind: 'agent-pick-kept', ...base, chosen: entryLabel(memo.entry), reason, ...deps.ledgerExtras?.(agentId, memo.entry, walk) });
      return { entry: memo.entry, quotaBlocked: false, reason, excluded, walk, kept: true };
    }

    const cardEngineRefusal = cardEngine ? deps.exclusion?.(agentId, cardEngine) ?? undefined : undefined;
    let pick: TierPick = pickAgentEntry({
      walk, readings, nowMs: deps.now(), pin: pin?.entry ?? null, pinSource: pin?.source,
      cardEngine, thresholds: deps.thresholds?.(), candidateOf, cardEngineRefusal
    });
    const claudeOk = walkMayFallToClaude(walk);
    // A wait for the card's set engine takes no fallback: Lime chose that engine for the card.
    const cardEngineWait = pick.cardEngineSkipped?.waits === true;
    if (!hard && claudeOk && pick.quotaBlocked && !walk.blocked && !cardEngineWait) pick = waitFallback(agentId, pick, walk, candidateOf);
    // The local model ranks after the Claude fallback: it is kept only when no Claude entry has room either.
    else if (!hard && claudeOk && pick.entry && isLocalEntry(pick.entry)) pick = claudeRoom(agentId, pick, walk, candidateOf) ?? pick;
    const engineRefused = cardEngine ? cardEngineIneligible(walk, cardEngine, cardEngineRefusal) : undefined;
    // Sent on a silent pick too: a headless wake (report: false) is the only pick an agent-sdk worker makes.
    if (cardEngine && engineRefused) reportIneligibleCardEngine(agentId, cardEngine, engineRefused, pick, step, card?.id);
    const outranked = pin ? pinOutrankedBy(walk, pin.entry) : undefined;
    if (pin && outranked && !cardEngineWait && pick.tier !== outranked && req.report !== false) reportEscalatedPin(agentId, pin, outranked, pick, step, card?.id);
    // A live session keeps its model when the pick differs: the change is decided once per step and applies at the next fresh start.
    if (req.live && pick.entry && current && !pick.quotaBlocked && !sameEntry(pick.entry, current) && !(walk.noSonnet && isSonnetOrBelow(current))) {
      const key = `${card?.id ?? ''}|${step?.kind ?? ''}|${step?.difficulty ?? ''}|${entryLabel(pick.entry)}`;
      const first = deferredPicks.get(agentId) !== key;
      deferredPicks.set(agentId, key);
      const kept = `${label}; kept the live session on ${entryLabel(current)}: ${entryLabel(pick.entry)} applies at its next fresh start (${pick.reason})`;
      if (first) deps.ledger({ kind: 'agent-pick', ...base, chosen: entryLabel(current), previous: entryLabel(current), changed: false, deferred: entryLabel(pick.entry), reason: kept });
      switchRuns.delete(agentId);
      return { entry: current, quotaBlocked: false, reason: kept, excluded, walk, kept: true };
    }
    // The pick matches the session again: a later change to another pick is a new decision.
    if (req.live) deferredPicks.delete(agentId);
    const away = walk.reservedAway.map((r) => `${describeReservation(r)}: excluded`).filter((n) => !pick.reason.includes(n) && !walk.notes.includes(n));
    const reason = [label, pick.reason, ...away].join('; ');
    const emptyKey = `${current ? entryLabel(current) : ''}|${excluded.map((x) => `${entryLabel(x.entry)}: ${x.reason}`).join('; ')}`;
    if (pick.entry) emptyWalkReported.delete(agentId);
    else if (!pick.quotaBlocked && !walk.walk.length && !walk.blocked && emptyWalkReported.get(agentId) !== emptyKey) {
      emptyWalkReported.set(agentId, emptyKey);
      // Nothing on the walk may run this agent, so it stays on whatever it last ran: say so, loudly.
      const why = current ? walk.excluded.find((x) => sameEntry(x.entry, current)) : undefined;
      deps.ledger({
        kind: 'agent-pick-error', ...base,
        error: `every engine on the walk is ruled out for ${agentId} (${excluded.map((x) => `${entryLabel(x.entry)}: ${x.reason}`).join('; ') || 'none configured'}); keeping ${current ? `current engine ${entryLabel(current)}${why ? ` is ruled out too (${why.reason})` : ''}` : 'no current engine'}`
      });
    }
    const writing = walk.writingEntry;
    if (writing && card?.id && pick.entry && !sameEntry(pick.entry, writing)) {
      const key = `${agentId}|writing|${card.id}|${step?.number ?? ''}|${entryLabel(pick.entry)}`;
      if (!reported.has(key)) {
        reported.add(key);
        const why = walk.excluded.find((x) => sameEntry(x.entry, writing))?.reason;
        deps.noteCard?.(card.id, `Writing ${label} starts on ${entryLabel(pick.entry)}, not ${entryLabel(writing)}: ${why ?? pick.reason}`);
      }
    }
    const skip = pick.cardEngineSkipped;
    const note = skip ? cardEngineNote(skip, label) : null;
    if (note && card?.id) {
      const key = `card-engine|${card.id}|${note}`;
      if (!reported.has(key)) {
        reported.add(key);
        deps.noteCard?.(card.id, note);
      }
    }
    deps.ledger({
      kind: 'agent-pick', ...base, chosen: pick.entry ? entryLabel(pick.entry) : null,
      previous: current ? entryLabel(current) : undefined,
      changed: !!pick.entry && !!current && !sameEntry(pick.entry, current),
      reason, pickedTier: pick.tier,
      ...(pin ? { pin: entryLabel(pin.entry), pinSource: pin.source, pinHonoured: pick.pinned === true } : {}),
      ...(pick.cardEngine ? { cardEngine: true } : {}),
      ...(pick.cardEngineSkipped ? { cardEngineSkipped: pick.cardEngineSkipped } : {}),
      excluded: excluded.length ? excluded.map((x) => `${entryLabel(x.entry)}: ${x.reason}`) : undefined,
      ...escalationLedger(walk, pick),
      ...deps.ledgerExtras?.(agentId, pick.entry, walk)
    });
    deps.log?.(buildModelPick({
      agentId, ...(card?.id ? { card: card.id } : {}), ...(step ? { step: stepFields(step) } : {}),
      difficulty: (walk as AgentWalk & { difficulty?: string }).difficulty, walk, pick, readings: deps.readings(),
      candidateOf: (e) => deps.candidateOf(agentId, e), thresholds: deps.thresholds?.(), ...(current ? { previous: entryLabel(current) } : {}),
      sendBacks: card?.sendBacks
    }));
    // A quota-blocked pick waits for room and the god is never re-spawned by the picker, so neither counts as a switch loop.
    if (!isGod && !pick.quotaBlocked && req.report !== false) noteSwitchLoop(agentId, base, pick.entry, current);
    if (!isGod && pick.entry && !pick.quotaBlocked) memos.set(agentId, { entry: pick.entry, kind: step?.kind, difficulty: step?.difficulty, walkKey: key, ...(card?.id ? { cardId: card.id } : {}), ...(cardEngineLabel ? { cardEngine: cardEngineLabel } : {}) });
    else memos.delete(agentId);
    return { entry: pick.entry, quotaBlocked: pick.quotaBlocked, reason, excluded, walk, kept: false, ...(cardEngineWait ? { cardEngineWait: true } : {}) };
  }

  /** The agent idled or its pin was cleared: its next fresh start walks again. */
  function forget(agentId: string): void { memos.delete(agentId); }

  return { choose, forget };
}

export type AgentPicker = ReturnType<typeof createAgentPicker>;

/** The entry a recorded session reopens on. The Boss takes its tier's pick when that runs on the same engine,
 *  so a restart does not keep it on a lighter model; another engine could not reopen the session. */
export function resumeEntryOnTier(recorded: AgentModelEntry, isGod: boolean, pick: () => AgentModelEntry | null): AgentModelEntry {
  const own = isGod ? pick() : null;
  return own && own.provider === recorded.provider ? own : recorded;
}

/** The entry a session waiting to resume after a Camp restart comes back on, or null to fall through to the pick.
 *  The Boss never resumes on a model its ruling refuses (a Fable recorded before the ruling). */
export function restartResumeEntry(
  recorded: { engine: string; model?: string | null } | null,
  current: AgentModelEntry | undefined,
  isGod: boolean,
  refused: (e: AgentModelEntry) => unknown,
  /** A recorded Sonnet is not resumed on work that never runs on it; the pick chooses instead. */
  noSonnet: NoSonnetWork | undefined
): AgentModelEntry | null {
  if (!recorded) return null;
  const entry: AgentModelEntry = current && current.provider === recorded.engine
    ? current
    : { provider: recorded.engine as AgentModelEntry['provider'], ...(recorded.model ? { model: recorded.model } : {}) };
  if (noSonnet && isSonnetOrBelow(entry)) return null;
  return isGod && refused(entry) ? null : entry;
}
