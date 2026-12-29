/** Camp MCP tool definitions, cards area (create_card, patch_card, dispatch). Moved from campTools.ts. */

import { TOKENS_SHAPE } from '../shared/closeFields';
import { WORK_KIND_GUIDE } from '../shared/workKind';
import { CARD_NEEDS, CARD_NEEDS_DESCRIPTION } from '../shared/cardNeeds';
import type { BossPatchField } from './taskPatchShared';
import { HARM_EVIDENCE_SCHEMA, HARM_SCHEMA } from '../shared/campCardBar';
import { ANSWERS_SCHEMA, OPPORTUNITY_FIELDS, STEPS_SCHEMA, LANE_SCHEMA, TESTS_SCHEMA, BLIND_SCHEMA, APPROVAL_REQUIRED_SCHEMA, CARD_RELATION_FIELDS, VALID_PROJECTS, CREATE_STATUSES, type McpToolDefinition } from './campToolSchemas';

const BLOCKS_MERGES_SCHEMA = { type: ['string', 'null'], description: "Project whose merges this card blocks: under that project's focus the pool claims it first. null clears." };

export const CREATE_CARD_TOOL: McpToolDefinition = {
  name: 'create_card',
  description: 'Create a task card on the Camp board. Returns once the harness applied or refused the edit: ok:true with the real id and applied fields, or ok:false with the reason and refused payload (fix and resend this turn); no answer in time: ok:false \"not applied\", or \"unconfirmed\" (read the card before resending). Blocked is derived from waits (dependsOn, humanQAAppend, backloggedAt), never a status: pass question_md + answers or dependsOn in the create so the card is born waiting, its assignee unwoken.',
  inputSchema: {
    type: 'object',
    properties: {
      ...CARD_RELATION_FIELDS,
      title: { type: 'string', description: 'Short summary of the task' },
      description: { type: 'string', description: 'Task description / specification' },
      project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' },
      priority: { type: 'string', description: 'Priority: high, medium, or low' },
      assignee: { type: 'string', description: 'Agent ID for manual assignment' },
      assignment: { type: 'string', enum: ['pool', 'manual'], description: 'Use pool in place of assignee for generic code, research or neural-net' },
      preferredAssignee: { type: 'string', description: 'Optional preferred worker ID for a pool card' },
      difficulty: { type: 'string', description: 'easy, normal, or hard' },
      effort: { type: ['string', 'null'], description: 'Reasoning effort for this card\'s sessions only (low, medium, high, xhigh, max; null clears to the Camp setting); requires effortReason' },
      effortReason: { type: 'string', description: 'Why, in a few words' },
      kind: { type: 'string', description: WORK_KIND_GUIDE },
      kindReason: { type: 'string', description: 'Required to override kind "code" on WWR/HoverboardHostile/ChillSeekers cards naming splat, felt, sprite, strip or export, or kind image-making on a Claude-engine assignee (image work goes to an image worker with engines ["codex@50"] or the agy image-generator route)' },
      needs: { type: ['array', 'null'], items: { type: 'string', enum: [...CARD_NEEDS] }, description: CARD_NEEDS_DESCRIPTION },
      steps: STEPS_SCHEMA,
      tests: TESTS_SCHEMA,
      lane: LANE_SCHEMA,
      bugFix: { type: 'boolean', description: 'Bug fix: its close needs video' },
      blind: BLIND_SCHEMA,
      harm: HARM_SCHEMA,
      harmEvidence: HARM_EVIDENCE_SCHEMA,
      blocksMergesOf: BLOCKS_MERGES_SCHEMA,
      approvalRequired: APPROVAL_REQUIRED_SCHEMA,
      dependsOn: { type: 'array', items: { type: 'string' }, description: 'Ids of existing cards this card waits on; it does not start until they are done' },
      waitUntil: { type: ['string', 'null'], description: 'Park until this ISO time with a zone, e.g. 2026-12-09T08:25:00-06:00.' },
      id: { type: 'string', description: 'Custom task ID' },
      fromProposal: { type: 'string', description: "The proposalFile field of a Card proposal mail (also named in its body). It never shelves the card: only Lime puts a card in the Backlog, through backloggedAt with backlogQuote once he says backlog on the card" },
      fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the work may touch; merge refuses changes outside them' },
      status: { type: 'string', enum: [...CREATE_STATUSES], description: 'todo (default; wakes the assignee unless waiting on dependsOn/humanQA/backlog), doing, or done' },
      question_md: { type: 'string', description: 'A decision for Lime, asked on the new card (same rules as ask_lime question_md); the card is born blocked until he answers' },
      answers: ANSWERS_SCHEMA,
      ...OPPORTUNITY_FIELDS
    },
    required: ['title', 'project'],
    anyOf: [
      { required: ['assignee'] },
      { required: ['assignment'], properties: { assignment: { const: 'pool' } } }
    ]
  }
};

export const PATCH_CARD_TOOL: McpToolDefinition = {
  name: 'patch_card',
  description: 'Patch a card. Returns once the harness applied or refused the edit: ok:true with id and applied fields, or ok:false with the reason and refused payload (fix and resend this turn); no answer in time: ok:false \"not applied\", or \"unconfirmed\" (read the card before resending).',
  inputSchema: {
    type: 'object',
    properties: {
      ...CARD_RELATION_FIELDS,
      id: { type: 'string' },
      status: { type: 'string', description: 'todo, doing, blocked, or done' },
      title: { type: 'string' },
      description: { type: 'string' },
      project: { type: 'string', enum: VALID_PROJECTS as unknown as string[] },
      priority: { type: 'string', description: 'Priority: high, medium, or low' },
      assignee: { type: 'string', description: 'Agent ID (cannot be cleared)' },
      assignment: { type: 'string', enum: ['pool', 'manual'], description: 'Pin with manual and an assignee, or explicitly queue eligible unstarted work with pool' },
      preferredAssignee: { type: ['string', 'null'], description: 'Preferred pool worker ID, or null to clear' },
      difficulty: { type: 'string', description: 'easy, normal, or hard' },
      effort: { type: ['string', 'null'], description: 'Reasoning effort for this card\'s sessions only (low, medium, high, xhigh, max; null clears to the Camp setting); requires effortReason' },
      effortReason: { type: 'string', description: 'Why, in a few words' },
      kind: { type: 'string', description: WORK_KIND_GUIDE },
      kindReason: { type: 'string', description: 'Required to override kind "code" on WWR/HoverboardHostile/ChillSeekers cards naming splat, felt, sprite, strip or export, or kind image-making on a Claude-engine assignee (image work goes to an image worker with engines ["codex@50"] or the agy image-generator route)' },
      needs: { type: ['array', 'null'], items: { type: 'string', enum: [...CARD_NEEDS] }, description: CARD_NEEDS_DESCRIPTION },
      dirtyWorktreeResolution: { type: ['string', 'null'], enum: ['keep', 'discard', null] },
      designRows: { type: 'array', items: { type: 'string' }, description: 'Narrow a passed design: the test names of the rows to keep' },
      withdrawAsk: { type: 'object', description: 'Boss: take back your ask or a Camp ask', properties: { reason: { type: 'string' } }, required: ['reason'] },
      triageResolved: { type: 'boolean', enum: [true], description: 'Boss: the ruling is made; drop this card from the waiting-on-you list without a note' },
      blocksMergesOf: BLOCKS_MERGES_SCHEMA,
      writingLoadAccept: { type: 'boolean', enum: [true], description: 'Accept the commits held as "game-writing load could not be verified"; the merge resumes' },
      playerTextAnswer: { type: 'string', enum: ['keep', 'cut'], description: 'Rule on wording held as not asked for' },
      steps: STEPS_SCHEMA,
      tests: TESTS_SCHEMA,
      lane: LANE_SCHEMA,
      approvalRequired: APPROVAL_REQUIRED_SCHEMA,
      notes: { type: 'string', description: 'Replace notes' },
      notesAppend: { type: 'string' },
      brief: { type: 'string', description: 'Handoff brief' },
      briefAppend: { type: 'string' },
      result: { type: 'string', description: 'Outcome summary' },
      symptomCheck: { type: 'object', description: 'Fix card proof' },
      cannotReproduce: { type: 'object', description: 'Fix card: {reason}' },
      tokens: { type: 'object', description: 'Token cost, required to close a PokeCamp card (net higher waits for Lime to approve the ask; the harness records it): ' + TOKENS_SHAPE, properties: { net: { type: 'string', enum: ['lower', 'same', 'higher'] }, adds: { type: 'string' }, removes: { type: 'string' }, payer: { type: 'string' }, reason: { type: 'string' } }, required: ['net', 'adds', 'removes', 'payer', 'reason'] },
      bugFix: { type: 'boolean', description: 'Bug fix: its close needs video' },
      blind: BLIND_SCHEMA,
      owedQuestionSettled: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
      captureGrant: { type: 'number', description: 'Total extra Unity look captures for this card' },
      videoEvidence: { type: 'string', description: 'Absolute game video path' },
      noVideoReason: { type: 'string', description: 'Why no video applies' },
      coverage: { type: 'array', description: 'Closing a tests-first card whose handoff left uncovered steps: one entry per numbered step, {step, evidence} (shipped commit and its test); a step inside the card\'s scope that is not done goes back to its worker (send the card back), and only a step outside it is {step, card, outOfScope} (the follow-up card naming this one, and why the step lies outside it)', items: { type: 'object', properties: { step: { type: 'number' }, evidence: { type: 'string' }, card: { type: 'string' }, outOfScope: { type: 'string' } }, required: ['step'] } },
      reviewVerdicts: { type: 'object', description: 'Merge-review verdicts: {"<sha>#<n>": "false"|"fixed"|{"verdict":"real","card":"<follow-up id>","outOfScope":"<why>"}}. With a reviewer on the floor, the Boss may send only the outOfScope form; it frees a held merge ask. A real finding in the card\'s scope goes back to its worker on this card, then is "fixed". A close with an unjudged finding is refused' },
      mergesAppend: { type: 'object', description: 'Link a merge to the card: {sha, repo, target}. The harness and the merge tool (with cardId) do it; use it only for a merge done by hand', properties: { sha: { type: 'string' }, repo: { type: 'string' }, target: { type: 'string' } }, required: ['sha', 'repo', 'target'] },
      merge: { type: 'boolean', description: 'false closes a dropped card unmerged' },
      humanQAAppend: { type: 'object', description: '{q, answers, opportunity? or noOpportunity? (as in create_card)}' },
      dependsOn: { type: 'array', items: { type: 'string' } },
      waitUntil: { type: ['string', 'null'], description: 'Park until this ISO time with a zone, e.g. 2026-12-09T08:25:00-06:00. null lifts it (needs notesAppend).' },
      backloggedAt: { type: ['string', 'null'], description: 'ISO time to shelve (only when Lime said backlog on this card; requires backlogQuote), or null to un-backlog' },
      backlogQuote: { type: 'string', description: 'Exact quote of Lime\'s answer on this card saying backlog; Camp refuses a shelve whose quote is not in the card\'s answers' },
      waitingOn: { type: 'null', description: 'Lift a park; needs notesAppend.' },
      fence: { type: 'array', items: { type: 'string' }, description: 'Path globs the work may touch; merge refuses changes outside them' },
      resultsAppend: { type: 'object', description: 'Add a Results tab entry: {text, label: "answer"|"check", images?, videos?, opportunity? or noOpportunity? (as in create_card)}', properties: { text: { type: 'string' }, opportunity: { type: 'string' }, noOpportunity: { type: 'string' }, label: { type: 'string', enum: ['answer', 'check'] }, images: { type: 'array', items: { type: 'string' } }, videos: { type: 'array', items: { type: 'string' } } }, required: ['text', 'label'] },
      difficultyReason: { type: 'string' },
      deadline: { type: ['string', 'null'], description: 'ISO date the answer to this ask gates (a festival submission, a run); feeds the ASK ME priority; null clears it' },
      engine: { type: ['string', 'null'], description: 'Model override ("provider/model", or null to clear) from Lime\'s words; requires engineQuote' },
      engineQuote: { type: 'string', description: 'Exact quote of Lime\'s answer requesting the engine' },
      netAllow: { type: 'array', items: { type: 'string' }, description: 'Host names the assignee may reach' },
      approveAction: { type: 'object', description: 'Action the harness runs when Lime approves' },
      reviewPassed: { type: ['object', 'null'], description: 'Record that your review passed at head H: {repo, worktree, branch, target, head, tokens?, coverage?}. A worker done whose rebase changes nothing but the base (same patch ids, green # lines) is then merged and closed by the harness with no second review; null clears' },
      nickname: { type: ['string', 'null'], description: 'Agent nickname' },
      testsReady: { type: 'object', description: 'Tests-first checkpoint {branch, worktree, head, uncovered}' },
      stepDone: { type: 'object', description: 'Finish a step {step, summary}' },
      escalate: { type: 'object', description: 'Escalate model tier {reason}' },
      rework: { type: 'object', description: 'Send the card back to its worker: fixes (the fix list, kept on the card); escalate false for small errors or {reason} when the model failed (moves it up a tier). The card goes to todo and a fresh session starts', properties: { fixes: { type: 'string' }, escalate: { oneOf: [{ type: 'boolean', enum: [false] }, { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] }] }, noCodeChange: { type: 'boolean', description: 'true when the fixes need no commit: the next done may stay at the same head and goes to review' } }, required: ['fixes', 'escalate'] }
    } satisfies Record<BossPatchField, object> & Record<string, object>,
    required: ['id']
  }
};

export const DISPATCH_TOOL: McpToolDefinition = {
  name: 'dispatch',
  description: 'Assign card and record work contract without sending a direct message',
  inputSchema: {
    type: 'object',
    properties: {
      card: { description: 'Card ID string or card creation object (a new PokeCamp code card needs harm and harmEvidence, as in create_card)' },
      assignee: { type: 'string', description: 'Agent ID to dispatch to' },
      contract: { description: '4-part contract string or {objective, output, tools, boundaries} object' },
      project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' }
    },
    required: ['card', 'assignee', 'contract']
  }
};
