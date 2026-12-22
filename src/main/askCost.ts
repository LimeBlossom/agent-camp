/** Card 663: the cost a harness ask to Lime states, and the key that tells a later pass the cost moved. */
import { createHash } from 'node:crypto';

type Tokens = { net?: unknown; adds?: unknown; removes?: unknown } | null | undefined;

const COST_LINE = /^Cost:.*$/m;
const MARKER = /<!-- costKey:(\S+) -->/;
const KEY_LENGTH = 10;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** One line stating what the card costs: net and what it adds and removes. Empty when the card has no Token cost. */
export function costLine(tokens: Tokens): string {
  if (!tokens || typeof tokens !== 'object') return '';
  const parts = [text(tokens.net) && `net ${text(tokens.net)}`, text(tokens.adds) && `adds ${text(tokens.adds)}`, text(tokens.removes) && `removes ${text(tokens.removes)}`].filter(Boolean);
  return parts.length ? `Cost: ${parts.join('; ')}.` : '';
}

export function costKey(tokens: Tokens): string {
  return createHash('sha1').update(costLine(tokens)).digest('hex').slice(0, KEY_LENGTH);
}

export const costMarker = (tokens: Tokens): string => `<!-- costKey:${costKey(tokens)} -->`;

/** The costKey a harness ask was written with; undefined for any ask the harness did not write (a Boss ask). */
export function askCostKey(q: unknown): string | undefined {
  return typeof q === 'string' ? MARKER.exec(q)?.[1] : undefined;
}

/** The same ask text with the cost line and key of the card's current Token cost. */
export function withCost(q: string, tokens: Tokens): string {
  const line = costLine(tokens);
  const marker = costMarker(tokens);
  const body = COST_LINE.test(q) ? q.replace(COST_LINE, () => line) : MARKER.test(q) ? q.replace(MARKER, () => `${line}\n\n${marker}`) : `${q}\n\n${line}`;
  return MARKER.test(body) ? body.replace(MARKER, () => marker) : `${body}\n\n${marker}`;
}
