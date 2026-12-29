/** save_opportunity, the one tool for opportunities: the Boss's camp server and the outside camp-propose server both serve it. Plain node. */
import type { McpToolDefinition } from './campToolSchemas';
import { STEP_OWNERS, UNKNOWN_CLOSES, type OpportunityChange } from '../shared/opportunities';
import { queueOpportunityChange } from './opportunityStore';

export const SAVE_OPPORTUNITY = 'save_opportunity';

export const SAVE_OPPORTUNITY_TOOL: McpToolDefinition = {
  name: SAVE_OPPORTUNITY,
  description: "Track something that is lost for good after a closing date (an application, event sign-up, filing, renewal) with the dated steps to make it, or change one. Without id it adds one (title and closes required; never make up a closing date); with id it changes only the fields given. The work itself stays in cards: link the cardId doing all of a step; its close ticks it. A step with the cardId or id of another opportunity's step is shared, and finishing it finishes it for both. Current ones are in <hive>/opportunities.json. Returns the opportunity and step ids.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The opportunity to change; leave out to add one' },
      title: { type: 'string' },
      closes: { type: 'string', description: `Last day it can be taken, YYYY-MM-DD, or "${UNKNOWN_CLOSES}" when none is published` },
      decideBy: { type: 'string', description: `With closes "${UNKNOWN_CLOSES}": Camp's own target day to decide by, YYYY-MM-DD` },
      url: { type: 'string', description: 'Where to take it: the form or sign-up page' },
      project: { type: 'string', description: 'Project it is for' },
      kind: { type: 'string', description: 'Free text, such as festival, grant, renewal' },
      notes: { type: 'string', description: 'Requirements and facts that do not fit a step' },
      steps: {
        type: 'array',
        description: 'Steps to add (no id) or change (id), in order',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            owner: { type: 'string', enum: [...STEP_OWNERS], description: 'human: only the human can do it. camp: a card does it' },
            due: { type: 'string', description: 'Finish by, YYYY-MM-DD; the closing or decideBy day when left out' },
            cardId: { type: 'string', description: 'The card that does this step' },
            done: { type: 'boolean', description: 'For a step without a card' },
            remove: { type: 'boolean', description: 'Take the step off this opportunity' }
          }
        }
      },
      submitted: { type: 'string', description: 'Ends it as taken. The proof: confirmation number, link, email or file path' },
      skipped: { type: 'string', description: "Ends it as passed on. Only on the human's decision, in their words; never decide it for them" },
      reopen: { type: 'boolean', description: 'Undo submitted or skipped' }
    }
  }
};

/** Queues the call; `text` is what the caller reads. */
export function saveOpportunity(hiveRoot: string, args: Record<string, unknown>, by: string): { ok: boolean; text: string } {
  const r = queueOpportunityChange(hiveRoot, args as OpportunityChange, by);
  return r.ok ? { ok: true, text: `Saved; Camp applies it within seconds while it runs.\n${r.summary}` } : { ok: false, text: r.error };
}
