/** Shared schema fragments and types for the Camp MCP tool definitions (split out of campTools.ts). */

import { ASK_KINDS, RESULT_LABELS } from '../shared/resultsFeed';
import { WORK_KINDS } from '../shared/workKind';
import { DIFFICULTIES } from '../shared/difficulty';
import { CARD_NEEDS } from '../shared/cardNeeds';
import { EFFORT_LEVELS } from '../shared/effort';

export const YES_NO = 'yes_no';

export const FENCE_ERROR = 'fence must be a list of non-empty strings.';
export const DEPENDS_ON_ERROR = 'dependsOn must be a list of existing card ids.';
export const NEEDS_ERROR = `needs must be a list of ${CARD_NEEDS.join(', ')}, or null to clear it.`;

export const VALID_PROJECTS = [
  'HoverboardHostile',
  'WWR',
  'ChillSeekers',
  'ChillSeekersDemake', 'LitRPGEngine',
  'PokeCamp',
  'Studio',
  'CCT',
  'DoggosInDungeon',
  'HomeTodo',
  'Rulings',
  'Vault',
  'Catalog'
] as const;

export type ValidProject = typeof VALID_PROJECTS[number];


export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    anyOf?: Array<{ required: string[]; properties?: Record<string, unknown> }>;
  };
}

export const ON_APPROVE_SCHEMA = {
  type: 'object',
  description: 'Merge sign-off (type "merge"), or a ~/.claude change (type "claude-config": patch = absolute path of a git diff against ~/.claude, why; Lime approves the exact diff and the harness applies it). Merge: on "good", harness preflights, fast-forwards branch into target, pushes it unforced (target moved: cherry-pick or worker rebase), closes card, mails worker; other answers go to worker or you',
  properties: {
    type: { type: 'string', enum: ['merge', 'claude-config'] },
    patch: { type: 'string', description: 'claude-config: absolute path of the git diff (git diff origin/HEAD HEAD in a clone with the change committed), at most 20000 characters' },
    why: { type: 'string', description: 'claude-config: one line on why the change is needed; Lime reads it with the diff' },
    repo: { type: 'string', description: 'Absolute path of the target repository (main tree)' },
    worktree: { type: 'string', description: 'Absolute path of the worker worktree' },
    branch: { type: 'string', description: 'Source branch name' },
    target: { type: 'string', description: 'Target branch name; must be checked out in repo' },
    head: { type: 'string', description: 'Sha Lime is approving; defaults to the branch tip now. A branch that moves after the ask goes back to you' }
  },
  required: ['type']
};

export const ASK_KIND_SCHEMA = {
  type: 'string',
  enum: [...ASK_KINDS],
  description: 'decision: blocks the card until Lime answers (ASK ME). result: nothing to answer, listed on the Results tab, card status untouched'
};

export const CREATE_STATUSES = ['todo', 'doing', 'done'] as const;

export const ANSWERS_SCHEMA = {
  description: 'Decision only: "yes_no", or the option labels (two or more) exactly as they appear in question_md, e.g. ["A","B"]. Not needed with on_approve',
  oneOf: [{ type: 'string', enum: [YES_NO] }, { type: 'array', items: { type: 'string' }, minItems: 2 }]
};

export const RESULT_LABEL_SCHEMA = {
  type: 'string',
  enum: [...RESULT_LABELS],
  description: 'Result only: answer (replies to a question Lime asked) or check (a final check that passed)'
};

export const OPPORTUNITY_FIELDS = {
  opportunity: { type: 'string', description: 'Text about something to apply for, enter, sign up for, file or renew: its open save_opportunity id' },
  noOpportunity: { type: 'string', description: 'Instead of opportunity: why none applies' }
};

export const STEPS_SCHEMA = {
  type: ['array', 'null'],
  items: {
    type: 'object',
    properties: { title: { type: 'string' }, kind: { type: 'string', enum: [...WORK_KINDS] }, difficulty: { type: 'string', enum: [...DIFFICULTIES] }, effort: { type: 'string', enum: [...EFFORT_LEVELS], description: 'Effort for this step\'s sessions; empty follows the card, then the setting' } },
    required: ['title', 'kind'],
    additionalProperties: false
  },
  description: 'Ordered steps when one card holds work of more than one kind; the assignee\'s engine follows the current step. A step may carry its own difficulty (easy|normal|hard) for its session\'s model, e.g. an easy tests step on a hard card; without it the card\'s difficulty applies, and an escalation raises only the step it is sent on. A step titled "tests" (kind code) finishes with testsReady, any other with the worker\'s stepDone. Without steps a card runs its own kind, with tests (code) first when tests is on. null clears'
};

export const LANE_SCHEMA = { type: ['string', 'null'], enum: ['small', null], description: 'small: one objective, no design choice, a few lines. No tests step unless tests is true; closes at its merge with no Boss turn; null clears' };
export const TESTS_SCHEMA = { type: 'boolean', description: 'Card has a tests step (default: code only)' };
export const BLIND_SCHEMA = { type: 'boolean', description: 'Worker answers unprompted: no exploration helper' };

export const APPROVAL_REQUIRED_SCHEMA = {
  type: 'boolean',
  description: 'Set true for work that needs Lime’s approval before merge'
};

export const CARD_RELATION_FIELDS = {
  related: { type: 'array', items: { type: 'string' }, description: 'Related card IDs. Replaces the list and updates both sides.' },
  supersededBy: { type: 'string', description: 'Replacement card ID. Drops this card without merging and moves its open ask when possible.' }
};
