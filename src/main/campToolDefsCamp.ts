/** Camp MCP tool definitions, camp area (restart_camp, unity_hold, run_credits_card, capture_page). Moved from campTools.ts. */

import { CREDITS_CARD_MODES } from '../shared/creditsCardRun';
import { CAPTURE_ROUTES, CAPTURE_UI_KEYS, CAPTURE_VIEWS } from '../shared/pageCapture';
import { type McpToolDefinition } from './campToolSchemas';

export const RESTART_CAMP_TOOL: McpToolDefinition = {
  name: 'restart_camp',
  description: 'Boss only. Wrap up and restart the packaged Linux Camp on current.AppImage. Camp mails the outcome to the Boss. Merges, autobuilds and workers that cannot resume block it without force; resumable agents continue after it. cancel: true clears a pending shutdown and releases held work.',
  inputSchema: {
    type: 'object',
    properties: {
      when: { type: 'string', enum: ['now'], description: 'now (default) restarts within 5 min.' },
      cancel: { type: 'boolean', description: 'Clear a pending shutdown; takes no other field.' },
      force: { type: 'boolean', description: 'Allow restart while work is active.' }
    }
  }
};

export const UNITY_HOLD_TOOL: McpToolDefinition = {
  name: 'unity_hold',
  description: 'Boss only: set or clear a hold on Unity runs. While a hold is set the Unity broker refuses every run request (no Unity starts) except from agents in allow, and tells the requester. Takes effect on the next request; no restart.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['set', 'clear'] },
      reason: { type: 'string', description: 'Required for set: shown to every refused agent' },
      allow: { type: 'array', items: { type: 'string' }, description: 'Agent ids still allowed to run Unity during the hold' }
    },
    required: ['action']
  }
};

export const RUN_CREDITS_CARD_TOOL: McpToolDefinition = {
  name: 'run_credits_card',
  description: 'Run a card on Anthropic promo credits via the isolated Agent SDK runner (never subscription; leaves card blocked awaiting boss review)',
  inputSchema: {
    type: 'object',
    properties: {
      cardId: { type: 'string', description: 'Card id to run' },
      mode: { type: 'string', enum: [...CREDITS_CARD_MODES], description: 'readonly (default) or edit' },
      model: { type: 'string', description: 'Anthropic model id (default claude-sonnet-5-6)' },
      maxBudgetUsd: { type: 'number', description: 'Budget cap in USD (default 1.00)' },
      maxTurns: { type: 'number', description: 'Max Agent SDK turns (default 40)' },
      cwd: { type: 'string', description: 'Optional absolute working directory (worktree/scratch for edit mode)' }
    },
    required: ['cardId']
  }
};

export const CAPTURE_PAGE_TOOL: McpToolDefinition = {
  name: 'capture_page',
  description: 'PNG of Camp\'s phone page rendered offscreen in Camp (no browser, token stays in Camp); returns the file path. Workers send the same body as act capture-page to harness.',
  inputSchema: {
    type: 'object',
    properties: {
      view: { type: 'string', enum: [...CAPTURE_VIEWS], description: 'phone 390x844 (default) or desktop 1440x900' },
      route: { type: 'string', enum: [...CAPTURE_ROUTES], description: 'tab (default floor)' },
      width: { type: 'number' },
      height: { type: 'number' },
      uiState: { type: 'object', description: `URL-only state, never saved: ${CAPTURE_UI_KEYS.join(', ')}` }
    }
  }
};
