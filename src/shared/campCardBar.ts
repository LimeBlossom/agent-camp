/** The bar for a new card on Camp itself: a code card for project PokeCamp states the harm that earns it, with evidence.
 *  Anything smaller is fixed on the spot or dropped. Other projects, and Camp cards of another kind, are not held to it. */

export const CARD_HARMS = ['loses-work', 'blocks-merge', 'wastes-lime-time', 'lime-asked'] as const;
export type CardHarm = (typeof CARD_HARMS)[number];
export interface CardHarmFields { harm?: CardHarm; harmEvidence?: string }

export const CAMP_BAR_PROJECT = 'PokeCamp';
/** Long enough that a bare "yes" or "see above" does not pass for evidence. */
export const HARM_EVIDENCE_MIN_CHARS = 20;

const isHarm = (v: unknown): v is CardHarm => (CARD_HARMS as readonly unknown[]).includes(v);
const isEvidence = (v: unknown): v is string => typeof v === 'string' && v.trim().length >= HARM_EVIDENCE_MIN_CHARS;

export const HARM_SCHEMA = { type: 'string', enum: [...CARD_HARMS], description: 'Required for PokeCamp code work: the harm that earns a card. With none of these, fix it now or drop it' };
export const HARM_EVIDENCE_SCHEMA = { type: 'string', description: "With harm: what happened and where it was seen (card, log line, time). For lime-asked, Lime's own words" };

/** Why harm or harmEvidence has a wrong shape, on any project, or undefined. */
export function harmShapeError(c: { harm?: unknown; harmEvidence?: unknown }): string | undefined {
  if (c.harm !== undefined && !isHarm(c.harm)) return `harm must be one of ${CARD_HARMS.join(', ')}`;
  if (c.harmEvidence !== undefined && !isEvidence(c.harmEvidence)) return `harmEvidence must be text of at least ${HARM_EVIDENCE_MIN_CHARS} characters: what happened and where it was seen`;
  return undefined;
}

export const meetsCampBar = (c: { harm?: unknown; harmEvidence?: unknown }): boolean => isHarm(c.harm) && isEvidence(c.harmEvidence);

/** Why this new card or proposal is refused, or undefined. */
export function campCardBarError(c: { project?: unknown; kind?: unknown; harm?: unknown; harmEvidence?: unknown }): string | undefined {
  const shape = harmShapeError(c);
  if (shape) return shape;
  if (typeof c.project !== 'string' || c.project.trim() !== CAMP_BAR_PROJECT) return undefined;
  if (typeof c.kind === 'string' && c.kind.trim() && c.kind.trim() !== 'code') return undefined;
  if (meetsCampBar(c)) return undefined;
  return `A PokeCamp card needs harm (${CARD_HARMS.join(', ')}) and harmEvidence (what happened and where it was seen; for lime-asked, Lime's own words). If it did none of these, make no card: fix it in the work at hand or drop it.`;
}

/** The harm pair of a card or proposal, when it states a harm. */
export function harmFieldsOf(c: { harm?: unknown; harmEvidence?: unknown }): CardHarmFields {
  if (!isHarm(c.harm)) return {};
  return { harm: c.harm, ...(isEvidence(c.harmEvidence) ? { harmEvidence: c.harmEvidence.trim() } : {}) };
}
