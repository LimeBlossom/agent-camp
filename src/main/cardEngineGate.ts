/**
 * The check on a card edit that sets `engine`: an engine the card's current step cannot run is refused,
 * with what would make it run. The pick (agentPick.ts) reads the same rule, cardEngineIneligible.
 */
import { cardSteps, currentStep, stepLabel, type StepsCard } from '../shared/cardSteps';
import { entryLabel, parseModelEntry, type AgentModelEntry } from '../shared/modelEntry';
import { noSonnetWork } from '../shared/noSonnet';
import { artWalkSettings, cardWalkFields, parseModelTiers, resolveAgentWalk } from '../shared/modelTiers';
import { parseReservations } from '../shared/reservations';
import { isArtCard, type WorkKind } from '../shared/workKind';
import { claudeConfigHardCard } from './claudeConfigFence';
import { cardEngineIneligible } from './tierPick';
import type { CardEngineBlock, Raw } from './taskPatchShared';

const VISUAL_KIND: WorkKind = 'visual-judgment';

export interface StepEngineContext {
  cfg: { modelTiers?: unknown; reservations?: unknown } & Parameters<typeof artWalkSettings>[0];
  /** The holding worker's role: some roles never run on Sonnet (shared/noSonnet.ts). */
  role?: unknown;
  /** Why the card's agent cannot run an entry; absent when no worker holds the card. */
  exclusion?: (e: AgentModelEntry) => string | null;
  nowMs: number;
}

/** Why a worker on this card's current step could not run `engine`, or undefined when it could. */
export function stepEngineBlock(card: Raw, engine: AgentModelEntry, x: StepEngineContext): string | undefined {
  const { step, difficulty, escalation } = cardWalkFields(card as StepsCard & { escalation?: unknown });
  const walk = resolveAgentWalk({
    tiers: parseModelTiers(x.cfg.modelTiers),
    agentTier: 'strong',
    difficulty,
    ...(escalation ? { escalation } : {}),
    nowMs: x.nowMs,
    noSonnet: noSonnetWork({ kind: step?.kind, project: card.project, role: x.role }),
    ...(x.exclusion ? { exclusion: x.exclusion } : {}),
    ...artWalkSettings(x.cfg),
    reservations: parseReservations(x.cfg.reservations),
    cardEngine: engine,
    kind: step?.kind
  });
  return cardEngineIneligible(walk, engine, x.exclusion?.(engine));
}

/** The changes to the card that would let `engine` run, each one tried against `block` before it is offered. */
function engineRemedies(card: Raw, engine: AgentModelEntry, block: CardEngineBlock): string[] {
  const runs = (c: Raw): boolean => block(c, engine) === undefined;
  const current = currentStep(card as StepsCard);
  const steps = cardSteps(card as StepsCard);
  const out: string[] = [];

  for (let number = current.number + 1; number <= current.total; number++) {
    const later: Raw = { ...card, stepsDone: Array.from({ length: number - 1 }, (_, i) => ({ step: i + 1 })) };
    const at = currentStep(later as StepsCard);
    if (at.number !== number || !runs(later)) continue;
    out.push(`set it once ${stepLabel(at)} is current`);
    break;
  }

  // A step list needs a kind on every step, and a card without one works its steps as code.
  const listed = steps.map((s) => ({ ...s, kind: s.kind ?? 'code' }));
  const visual = { title: 'visual judgment', kind: VISUAL_KIND };
  if (runs({ ...card, steps: [...listed.slice(0, current.number - 1), visual, ...listed.slice(current.number - 1)] })) {
    out.push(`add a ${VISUAL_KIND} step ahead of this one (send steps in the same edit)`);
  }

  // Art cards and claude-config cards are always stored hard, so a lower difficulty would not stick.
  if (current.difficulty === 'hard' && !isArtCard(card) && !claudeConfigHardCard(card.fence)) {
    const lowered: Raw = {
      ...card, difficulty: 'normal',
      ...(Array.isArray(card.steps) ? { steps: steps.map((s, i) => (i === current.number - 1 ? { ...s, difficulty: 'normal' } : s)) } : {})
    };
    if (runs(lowered)) out.push('set this step to difficulty normal');
  }

  if (typeof card.assignee === 'string' && card.assignee && runs({ ...card, assignee: undefined })) {
    out.push(`give the card to a worker that can run ${entryLabel(engine)}`);
  }
  return out;
}

/** Why the card, as an edit would leave it, may not carry its `engine`, or undefined when it may. */
export function cardEngineRefusal(id: string, card: Raw, block: CardEngineBlock): string | undefined {
  if (typeof card.engine !== 'string' || card.status === 'done') return undefined;
  const parsed = parseModelEntry(card.engine);
  if (!parsed.ok) return undefined;
  const why = block(card, parsed.entry);
  if (!why) return undefined;
  const step = currentStep(card as StepsCard);
  const remedies = engineRemedies(card, parsed.entry, block);
  const fix = remedies.length ? `To make the pin work: ${remedies.join('; or ')}.` : 'No change to this card makes the pin work: ask Lime for another model.';
  return `engine ${entryLabel(parsed.entry)} refused: ${id} is on ${stepLabel(step)}, kind ${step.kind ?? 'not set'}, difficulty ${step.difficulty ?? 'not set'}, and ${why}. ${fix}`;
}
