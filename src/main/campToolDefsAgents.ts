/** Camp MCP tool definitions, agents area (send, floor, who, agent lifecycle, focus). Moved from campTools.ts. */

import { EFFORT_LEVELS } from '../shared/effort';
import { type McpToolDefinition } from './campToolSchemas';

export const SEND_TOOL: McpToolDefinition = {
  name: 'send',
  description: 'Send a message. To a worker only inform, agree, refuse or done: work for a worker is create_card or patch_card (a send-back is patch_card rework).',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Recipient agent ID, boss, or broadcast' },
      act: { type: 'string', description: 'request, inform, propose, query, agree, refuse, done' },
      subject: { type: 'string', description: 'Short subject line' },
      body: { type: 'string', description: 'Message body' },
      in_reply_to: { type: 'string', description: 'Message ID being replied to' },
    },
    required: ['to', 'act', 'subject', 'body']
  }
};

export const FLOOR_TOOL: McpToolDefinition = {
  name: 'floor',
  description: 'Get compact roster and open cards summary in a few hundred tokens',
  inputSchema: {
    type: 'object',
    properties: {}
  }
};

export const WHO_TOOL: McpToolDefinition = {
  name: 'who',
  description: 'One line on one agent: provider, model, state, open card (by id, name or prefix)',
  inputSchema: {
    type: 'object',
    properties: { agent: { type: 'string', description: 'Agent id or name' } },
    required: ['agent']
  }
};

export const RESTART_AGENT_TOOL: McpToolDefinition = {
  name: 'restart_agent',
  description: 'Boss only: end a hung agent session (whole process tree), write its handoff from the card brief and last activity, and start a fresh session on its current card with the next model on its tier walk (choosing a model is Lime\'s, so there is no model option). Refused for the Boss itself, and for an agent active in the last minutes unless force is true. Logged as agent-restart and noted on the card.',
  inputSchema: {
    type: 'object',
    properties: {
      agentId: { type: 'string', description: 'Agent id to restart' },
      reason: { type: 'string', description: 'Why: goes in the handoff, the log and the card note' },
      force: { type: 'boolean', description: 'Restart even when the session was active recently' }
    },
    required: ['agentId', 'reason']
  }
};

export const INTERRUPT_AGENT_TOOL: McpToolDefinition = {
  name: 'interrupt_agent',
  description: 'Boss only: stop an agent now. Esc ends its current turn, killRunning also kills the commands it started (never Camp or other agents), and the message is typed as its next prompt ahead of queued mail. An idle agent just gets the prompt; a dormant one gets mail. The result says which happened.',
  inputSchema: {
    type: 'object',
    properties: {
      agentId: { type: 'string', description: 'Agent id to interrupt' },
      message: { type: 'string', description: 'What it should do now (one short paragraph)' },
      killRunning: { type: 'boolean', description: 'Also kill its running commands (render, test run, batch job)' }
    },
    required: ['agentId', 'message']
  }
};

export const ARCHIVE_AGENT_TOOL: McpToolDefinition = {
  name: 'archive_agent',
  description: 'Boss only: retire an agent (archive it). Its folder, history and registry entry are kept; it leaves the floor and the live roster, mail no longer wakes it, and Lime can reopen it from the Archived list. Refused for the Boss itself, for an agent with an open todo or doing card, and for an agent with a live terminal session unless endSession is true, which ends that session (stops its process, closes its tab) and then archives; even then refused while the agent is mid-tool-call.',
  inputSchema: {
    type: 'object',
    properties: {
      agentId: { type: 'string', description: 'Agent id to archive' },
      reason: { type: 'string', description: 'Why, for the log' },
      endSession: { type: 'boolean', description: 'End the agent\'s live terminal session first, then archive. Needed for a stalled worker whose tab is still open.' }
    },
    required: ['agentId']
  }
};

export const UNARCHIVE_AGENT_TOOL: McpToolDefinition = {
  name: 'unarchive_agent',
  description: 'Boss only: restore an archived agent as dormant (folder, memory and worktrees kept); a card or mail then wakes it. Refused for an id that is unknown or not archived.',
  inputSchema: { type: 'object', properties: { agentId: { type: 'string', description: 'Archived agent id' } }, required: ['agentId'] }
};

export const CLEAR_PIN_TOOL: McpToolDefinition = {
  name: 'clear_pin',
  description: "Boss only: clear an agent's persisted model pin in Camp memory and roster.json (and godPin in config when called for the Boss), so its next fresh start follows its tier walk. Same path as the phone/UI clear-pin action; logged to log.jsonl.",
  inputSchema: { type: 'object', properties: { agentId: { type: 'string', description: 'Agent id whose model pin should be cleared' }, reason: { type: 'string', description: 'Optional reason, for the log' } }, required: ['agentId'] }
};

export const SET_FOCUS_TOOL: McpToolDefinition = {
  name: 'set_focus',
  description: 'Boss only: set or clear the project focus. The pool starts focus-project cards before any other; an idle worker still takes another project\'s card when no focus card fits it, and cards in progress are untouched. Pass project null to clear. Shown in the floor summary. Also changes the effort setting every agent\'s next session runs at (effort plus effortQuote; omit project to leave the focus).',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: ['string', 'null'], description: 'A project name from projects.json, or null for no focus' },
      effort: { type: 'string', enum: [...EFFORT_LEVELS], description: 'The effort setting' },
      effortQuote: { type: 'string', description: 'Exact quote of Lime ordering that effort' }
    }
  }
};
