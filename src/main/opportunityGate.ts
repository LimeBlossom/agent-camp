/**
 * Text that puts an application, entry, sign-up, filing or renewal in front of the human must name its entry on the
 * Opportunities page. One check for every way in: the camp tools run it when called, planTaskMessage runs it on what
 * reaches the harness, raw outbox messages included. Plain node.
 */
import { isOpenOpportunity, localDay, type Opportunity } from '../shared/opportunities';
import { opportunityCue } from '../shared/opportunityCue';
import { findOpportunity } from './opportunityStore';
import { isRaw, type Raw } from './taskPatchShared';

export type OpportunityLookup = (id: string) => Opportunity | undefined;
export const NO_OPPORTUNITY_MAX_CHARS = 200;

/** The two fields, wherever they ride: an ask's arguments, humanQAAppend, resultsAppend, a stored entry. */
export interface OpportunityTag { opportunity?: unknown; noOpportunity?: unknown }

/** Only the fields that were given, trimmed, to copy from a checked source. */
export function opportunityTag(from: OpportunityTag): { opportunity?: string; noOpportunity?: string } {
  return {
    ...(typeof from.opportunity === 'string' ? { opportunity: from.opportunity.trim() } : {}),
    ...(typeof from.noOpportunity === 'string' ? { noOpportunity: from.noOpportunity.trim() } : {})
  };
}

/** Looks in the hive's opportunities, one still queued included; undefined without a hive root. */
export const hiveOpportunities = (hiveRoot: string | null | undefined): OpportunityLookup | undefined =>
  (hiveRoot ? (id) => findOpportunity(hiveRoot, id) : undefined);

/** Why this text may not go to the human yet, or null. */
export function opportunityTagError(text: unknown, tag: OpportunityTag, find: OpportunityLookup | undefined, now = new Date()): string | null {
  const { opportunity, noOpportunity } = tag;
  if (opportunity !== undefined && noOpportunity !== undefined) return 'give opportunity or noOpportunity, not both';
  if (noOpportunity !== undefined) {
    if (typeof noOpportunity === 'string' && noOpportunity.trim() && noOpportunity.trim().length <= NO_OPPORTUNITY_MAX_CHARS) return null;
    return `noOpportunity must say in at most ${NO_OPPORTUNITY_MAX_CHARS} characters why no opportunity applies`;
  }
  if (opportunity !== undefined) {
    if (typeof opportunity !== 'string' || !opportunity.trim()) return 'opportunity must be the id save_opportunity returned';
    return openOpportunityError(opportunity.trim(), find, now);
  }
  const cue = typeof text === 'string' ? opportunityCue(text) : null;
  if (!cue) return null;
  return `this is about something to apply for, enter, sign up for, file or renew ("${cue}"), so it must be on the Opportunities page. Call save_opportunity first (closes "unknown" with decideBy when no closing date is published), then send this again with opportunity: "<the id it returns>". If none applies, send noOpportunity: "<why>" instead`;
}

function openOpportunityError(id: string, find: OpportunityLookup | undefined, now: Date): string | null {
  if (!find) return `cannot check opportunity ${id}: no hive root`;
  let found: Opportunity | undefined;
  try { found = find(id); } catch (e) { return `cannot check opportunity ${id}: ${e instanceof Error ? e.message : String(e)}; try again`; }
  if (!found) return `unknown opportunity: ${id}. Use the id save_opportunity returned, or one in <hive>/opportunities.json`;
  if (isOpenOpportunity(found, localDay(now))) return null;
  return `opportunity ${id} (${found.title}) is no longer open: it is ${found.outcome?.kind ?? 'past its closing date'}. Name an open one, or send noOpportunity: "<why>"`;
}

/** The check over a card edit: the question and the result it would show the human. Unchecked shapes pass; badField refuses them. */
export function cardEditOpportunityError(b: Raw, find: OpportunityLookup | undefined): string | null {
  for (const [field, key] of [['humanQAAppend', 'q'], ['resultsAppend', 'text']] as const) {
    const entry = b[field];
    if (!isRaw(entry)) continue;
    const bad = opportunityTagError(entry[key], entry, find);
    if (bad) return `${field}: ${bad}`;
  }
  return null;
}
