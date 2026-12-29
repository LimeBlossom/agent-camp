/** Camp MCP tool definitions, asks area (ask_lime, ask_human, answer_ask). Moved from campTools.ts. */

import { TOKENS_SHAPE } from '../shared/closeFields';
import { ON_APPROVE_SCHEMA, ASK_KIND_SCHEMA, ANSWERS_SCHEMA, OPPORTUNITY_FIELDS, RESULT_LABEL_SCHEMA, type McpToolDefinition } from './campToolSchemas';

export const ASK_LIME_TOOL: McpToolDefinition = {
  name: 'ask_lime',
  description: 'Put something in front of Lime. kind "decision": work waits on his answer; it blocks the card and shows on ASK ME, and needs answers (option labels or "yes_no") or on_approve. on_approve {type: "claude-config"} applies a worker\'s ~/.claude diff once Lime approves it. kind "result": an answer to his own question or a final check that passed; it goes to the Results tab, needs no reply and never blocks the card',
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'ID of the card to ask question on' },
      kind: ASK_KIND_SCHEMA,
      question_md: { type: 'string', description: 'Markdown (starts with bold sentence, under ~700 chars): the question for a decision, the report for a result' },
      answers: ANSWERS_SCHEMA,
      label: RESULT_LABEL_SCHEMA,
      images: { type: 'array', items: { type: 'string' }, description: 'Image file paths to copy and embed' },
      videos: { type: 'array', items: { type: 'string' }, description: 'Video file paths to copy and embed as backticked paths' },
      ...OPPORTUNITY_FIELDS,
      on_approve: ON_APPROVE_SCHEMA,
      approve_answers: { type: 'array', items: { type: 'string' }, description: 'Option labels that approve, as a bare "good" would (on_approve, tokens or image asks). Required ([] if none) on an image/video ask with a merge' },
      tokens: { type: 'object', description: 'Decision on a PokeCamp card: the typed Token cost the merge or the answer is judged on (' + TOKENS_SHAPE + ')' },
      secret: { type: 'string', description: 'Decision only, instead of answers: "apikey:<backend>" shows Lime a masked key field that saves to Backend keys' }
    },
    required: ['card_id', 'kind', 'question_md']
  }
};

export const ASK_HUMAN_TOOL: McpToolDefinition = {
  name: 'ask_human',
  description: 'Alias for ask_lime (kind decision or result)',
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'ID of the card to ask question on' },
      kind: ASK_KIND_SCHEMA,
      question_md: { type: 'string', description: 'Markdown (starts with bold sentence, under ~700 chars): the question for a decision, the report for a result' },
      answers: ANSWERS_SCHEMA,
      label: RESULT_LABEL_SCHEMA,
      images: { type: 'array', items: { type: 'string' }, description: 'Image file paths to copy and embed' },
      videos: { type: 'array', items: { type: 'string' }, description: 'Video file paths to copy and embed as backticked paths' },
      ...OPPORTUNITY_FIELDS,
      on_approve: ON_APPROVE_SCHEMA
    },
    required: ['card_id', 'kind', 'question_md']
  }
};

export const ANSWER_ASK_TOOL: McpToolDefinition = {
  name: 'answer_ask',
  description: "Record an answer Lime gave you in chat on a card's open ASK ME, as if he typed it in Camp. Camp applies it within seconds (marked via boss-chat) and routes it to the assignee exactly like a UI answer; it never changes status or closes the card. Refused when the card has no open ASK ME. Returns the question answered so you can confirm it was the right one.",
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'Card id with the open ASK ME' },
      answer: { type: 'string', description: "Lime's exact words, even if a question" },
      recorded: { type: 'boolean', description: "true: the ask is already answered (e.g. Lime's chat or hedged approval arrived after); records Lime's approval against it, marked boss-recorded. The answer must be one approve word from Lime's reply (good, yes, ok, fine, it's fine, looks good, lgtm, ship it, ...), whole; Lime's other words go in your own note" }
    },
    required: ['card_id', 'answer']
  }
};
