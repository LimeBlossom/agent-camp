/**
 * Card proposals from Claude sessions outside the hive. A session calls propose_card on the
 * camp-propose MCP (campProposeMcpServer.ts), which drops one JSON file into
 * <hive>/card-proposals/. Main drains that folder into Boss mail; the Boss decides whether
 * a card exists. Outside sessions never get create_card. revise_proposal rewrites a proposal that
 * is still in that folder. The same server lists open ASK MEs,
 * relays Lime's answer to one (askRelay.ts), closes a Rulings card (rulingClose.ts) and takes a
 * report that outside work finished a card (outsideDone.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { VALID_PROJECTS, getValidProjects, type McpToolDefinition, type McpToolResponse } from './campTools';
import type { HiveMessage } from './hive';
import { DEFAULT_DROP_FOLDERS, processDropFolder } from './dropFolders';
import { listOpenAsks, writeAskAnswer } from './askRelay';
import { writeRulingClose } from './rulingClose';
import { writeOutsideDone } from './outsideDone';
import { SAVE_OPPORTUNITY, SAVE_OPPORTUNITY_TOOL, saveOpportunity } from './opportunityTool';
import { CARD_PROPOSALS_DIR, PROPOSAL_WHEN, readProposalWhen, type ProposalWhen } from './proposalWhen';
import { campCardBarError, harmFieldsOf, harmShapeError, HARM_EVIDENCE_SCHEMA, HARM_SCHEMA, type CardHarmFields } from '../shared/campCardBar';

export { CARD_PROPOSALS_DIR, PROPOSAL_WHEN, readProposalWhen, type ProposalWhen } from './proposalWhen';

export interface CardProposal extends CardHarmFields {
  title: string;
  description: string;
  project: string;
  priority?: string;
  /** Lime's timing, from the proposer: now, or backlog (shelved, wakes nobody). */
  when?: ProposalWhen;
  source: string;
  proposedAt: string;
  revisedAt?: string;
}

export const PROPOSE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'propose_card',
    description: 'Propose a Poke Camp card for work too large to do now, such as a structural fix for recurring friction. The Boss decides whether it becomes a card and who takes it. It works whether Camp is open or closed: a proposal waits in the queue until the Boss next reads it, so never hold one back or relaunch Camp to send it.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short summary of the work' },
        description: { type: 'string', description: 'Objective, what it would remove or fix, and the evidence' },
        project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'Project name' },
        priority: { type: 'string', description: 'Suggested priority: high, medium, or low. "next" (ahead of high) only when Lime himself asked for it on this item.' },
        harm: HARM_SCHEMA,
        harmEvidence: HARM_EVIDENCE_SCHEMA
      },
      required: ['title', 'description', 'project']
    }
  },
  {
    name: 'revise_proposal',
    description: 'Change a card proposal that is still queued, before the Boss has read it. Give the file propose_card returned and only the fields to change. Camp mails the queue to the Boss within a minute while it runs, so this mostly applies while Camp is closed. A proposal the Boss already has is refused; send a new propose_card saying what changed instead.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal: { type: 'string', description: 'The proposal file: the path propose_card returned, or its file name' },
        title: { type: 'string', description: 'New title' },
        description: { type: 'string', description: 'New description, whole: it replaces the old one' },
        project: { type: 'string', enum: VALID_PROJECTS as unknown as string[], description: 'New project name' },
        priority: { type: 'string', description: 'New suggested priority: high, medium, or low' },
        harm: HARM_SCHEMA,
        harmEvidence: HARM_EVIDENCE_SCHEMA
      },
      required: ['proposal']
    }
  },
  {
    name: 'list_open_asks',
    description: 'List Poke Camp cards with an open ASK ME question for Lime: card id, title, status, assignee and the question. Read-only.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'answer_ask',
    description: "Record Lime's answer to a card's open ASK ME, as if he typed it in Camp. Use only to relay what Lime said or did in this session. Camp applies it within seconds and routes it to the card's assignee; it never changes card status or closes a card. Returns the card id and the question answered so you can confirm it was the right one.",
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card id, from list_open_asks' },
        answer: { type: 'string', description: "Lime's answer, in his words where possible" }
      },
      required: ['cardId', 'answer']
    }
  },
  {
    name: 'close_ruling',
    description: "Record Lime's answer to a card in the Rulings project and close it (status done, the answer becomes its result). Use only when Lime has given the ruling in this session. Camp applies it within seconds. Refuses any card outside Rulings and any card already done; for other cards use answer_ask, which never closes. Returns the card id and title so you can confirm it was the right card.",
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Id of the Rulings card' },
        answer: { type: 'string', description: "Lime's ruling, in his words where possible" }
      },
      required: ['cardId', 'answer']
    }
  },
  {
    name: 'report_card_done',
    description: "Report that this session finished the work a card covers. With limeApproval, and a card nobody in the hive holds (todo, unassigned or the Boss's, no branch, no review, no open ASK ME), Camp closes the card within seconds with the report as its result. Any other report is noted on the card and mailed to the Boss, who reviews it and closes the card. Refuses an unknown card, a card already done and a Rulings card (use close_ruling). Returns the card id and title so you can confirm it was the right card.",
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Id of the card the work covers' },
        result: { type: 'string', description: 'What was done: the commits, the checks run and their results, and anything left open' },
        limeApproval: { type: 'string', description: "Lime's approving words about this work, given in this session. Leave it out when he has not approved it; never write it for him." }
      },
      required: ['cardId', 'result']
    }
  },
  SAVE_OPPORTUNITY_TOOL
];

/** The tools, with each `project` enum read from `<hive>/projects.json`. */
export function getProposeMcpTools(hiveRoot?: string): McpToolDefinition[] {
  const projects = [...getValidProjects(hiveRoot)];
  return PROPOSE_MCP_TOOLS.map((tool) => ({
    ...tool,
    ...(tool.inputSchema.properties.project
      ? { inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, project: { ...(tool.inputSchema.properties.project as object), enum: projects } } } }
      : {})
  }));
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** An "Update ..." proposal reports on a card that exists, so it needs no harm of its own. */
const UPDATE_TITLE = /^update\b/i;
const proposalBarError = (p: { title: string; project: string; harm?: unknown; harmEvidence?: unknown }): string | undefined =>
  UPDATE_TITLE.test(p.title) ? harmShapeError(p) : campCardBarError(p);

let proposalSeq = 0;

export function writeProposal(
  hiveRoot: string,
  args: Record<string, unknown>,
  source: string,
  now = new Date()
): { ok: boolean; path?: string; error?: string } {
  const title = str(args.title);
  const description = str(args.description);
  const project = str(args.project);
  const priority = str(args.priority);
  const when = str(args.when);
  if (!title) return { ok: false, error: 'title is required' };
  if (!description) return { ok: false, error: 'description is required' };
  if (!getValidProjects(hiveRoot).includes(project)) {
    return { ok: false, error: `project must be one of: ${getValidProjects(hiveRoot).join(', ')}` };
  }
  // Only Lime puts a card in the Backlog: a proposer cannot ask for it, even quoting him (the Boss asks Lime on the card).
  if (when === 'backlog') return { ok: false, error: 'when "backlog" is refused: only Lime puts a card in the Backlog. Propose it without when; if Lime said backlog, quote him in the description and the Boss asks him on the card.' };
  if (when && !(PROPOSAL_WHEN as readonly string[]).includes(when)) return { ok: false, error: `when, if given, must be: ${PROPOSAL_WHEN.join(', ')}` };
  const barErr = proposalBarError({ title, project, harm: args.harm, harmEvidence: args.harmEvidence });
  if (barErr) return { ok: false, error: barErr };
  if (!hiveRoot || !fs.existsSync(hiveRoot)) return { ok: false, error: `hive root not found: ${hiveRoot || '(HIVE_ROOT unset)'}` };
  const proposal: CardProposal = { title, description, project, ...(priority ? { priority } : {}), ...harmFieldsOf(args), when: 'now', source, proposedAt: now.toISOString() };
  const dir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  proposalSeq = (proposalSeq + 1) % 1_000_000;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  const file = path.join(dir, `${now.getTime()}-${process.pid}-${proposalSeq}-${slug}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(proposal, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return { ok: true, path: file };
}

/** The drain matches *.json only, so a proposal under this suffix is out of its reach while it is rewritten. */
const REVISING_SUFFIX = '.revising';

/**
 * Rewrites a proposal that still waits in card-proposals. The file is first renamed out of the drain's
 * match, so the drain cannot mail the old text and then file the new text as sent.
 */
export function reviseProposal(
  hiveRoot: string,
  args: Record<string, unknown>,
  now = new Date()
): { ok: boolean; path?: string; error?: string } {
  const name = path.basename(str(args.proposal));
  if (!name || name.startsWith('.') || !name.endsWith('.json')) return { ok: false, error: 'proposal is required: the file path or name propose_card returned' };
  const changes: Partial<CardProposal> = {};
  for (const field of ['title', 'description', 'project', 'priority'] as const) {
    if (args[field] !== undefined) changes[field] = str(args[field]);
  }
  const shapeErr = harmShapeError(args);
  if (shapeErr) return { ok: false, error: shapeErr };
  if (args.harm !== undefined) changes.harm = args.harm as CardProposal['harm'];
  if (args.harmEvidence !== undefined) changes.harmEvidence = str(args.harmEvidence);
  if (!Object.keys(changes).length) return { ok: false, error: 'give at least one of title, description, project, priority, harm, harmEvidence to change' };
  if (changes.title === '') return { ok: false, error: 'title cannot be emptied' };
  if (changes.description === '') return { ok: false, error: 'description cannot be emptied' };
  if (changes.project !== undefined && !getValidProjects(hiveRoot).includes(changes.project)) {
    return { ok: false, error: `project must be one of: ${getValidProjects(hiveRoot).join(', ')}` };
  }
  const dir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
  const file = path.join(dir, name);
  const held = `${file}${REVISING_SUFFIX}`;
  // A revise that died mid-rewrite leaves the proposal under the held name, where the drain never looks.
  if (fs.existsSync(held) && !fs.existsSync(file)) fs.renameSync(held, file);
  try {
    fs.renameSync(file, held);
  } catch {
    if (fs.existsSync(path.join(dir, '.done', name))) {
      return { ok: false, error: `${name} already reached the Boss, so it can no longer be revised. Send a new propose_card titled "Update: <its title>" saying what changed.` };
    }
    return { ok: false, error: `no queued proposal ${name} in ${dir}` };
  }
  try {
    const queued: unknown = JSON.parse(fs.readFileSync(held, 'utf8'));
    if (!queued || typeof queued !== 'object' || Array.isArray(queued)) throw new Error(`${name} is not a proposal`);
    const revised = { ...(queued as CardProposal), ...changes, revisedAt: now.toISOString() };
    if (revised.priority === '') delete revised.priority;
    const barErr = proposalBarError(revised);
    if (barErr) throw new Error(barErr);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(revised, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
    fs.rmSync(held);
    return { ok: true, path: file };
  } catch (e) {
    if (!fs.existsSync(file)) fs.renameSync(held, file);
    return { ok: false, error: `could not revise ${name}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Sends each pending proposal to the Boss and moves it to .done; a proposal that fails to send stays for the next tick. */
export function drainProposals(hiveRoot: string, deliver: (msg: Partial<HiveMessage>) => void): number {
  const lane = DEFAULT_DROP_FOLDERS.find((f) => f.dir === CARD_PROPOSALS_DIR)!;
  return processDropFolder({ hiveRoot, folder: lane, deliver }).messagesSent ?? 0;
}

export function handleProposeMcpCall(
  toolName: string,
  args: Record<string, unknown>,
  context: { hiveRoot: string; cwd: string }
): McpToolResponse {
  const text = (t: string, isError = false): McpToolResponse => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: t }] });
  try {
    if (toolName === 'propose_card') {
      const r = writeProposal(context.hiveRoot, args, context.cwd);
      return r.ok ? text(`Proposed (${r.path}). It is queued: the Boss reads it within a minute while Camp runs, or when Camp next starts if it is closed. Nothing more to do.`) : text(r.error ?? 'failed', true);
    }
    if (toolName === 'revise_proposal') {
      const r = reviseProposal(context.hiveRoot, args);
      return r.ok ? text(`Revised. The Boss gets this version when Camp next mails the queue (${r.path}).`) : text(r.error ?? 'failed', true);
    }
    if (toolName === 'list_open_asks') {
      const asks = listOpenAsks(context.hiveRoot);
      if (!asks.length) return text('No card has an open ASK ME.');
      return text(asks.map((a) => `${a.cardId} [${a.status}${a.assignee ? `, ${a.assignee}` : ''}] ${a.title}\n  Q: ${a.question}`).join('\n'));
    }
    if (toolName === 'answer_ask') {
      const r = writeAskAnswer(context.hiveRoot, { cardId: args.cardId, answer: args.answer }, context.cwd);
      return r.ok
        ? text(`Answer queued for card ${r.cardId}. Question answered: ${r.question}\nCamp records it on the card and routes it to the assignee within seconds while it runs.`)
        : text(r.error ?? 'failed', true);
    }
    if (toolName === 'close_ruling') {
      const r = writeRulingClose(context.hiveRoot, { cardId: args.cardId, answer: args.answer }, context.cwd);
      return r.ok
        ? text(`Close queued for ruling card ${r.cardId} (${r.title}). Camp records the answer as its result and marks it done within seconds.`)
        : text(r.error ?? 'failed', true);
    }
    if (toolName === 'report_card_done') {
      const r = writeOutsideDone(context.hiveRoot, { cardId: args.cardId, result: args.result, limeApproval: args.limeApproval }, context.cwd);
      if (!r.ok) return text(r.error ?? 'failed', true);
      return text(r.approved
        ? `Report queued for card ${r.cardId} (${r.title}). While Camp runs it closes the card within seconds if nobody in the hive holds it; otherwise the Boss gets the report to review.`
        : `Report queued for card ${r.cardId} (${r.title}). It carries no approval from Lime, so the Boss gets it to review and close while Camp runs.`);
    }
    if (toolName === SAVE_OPPORTUNITY) {
      const r = saveOpportunity(context.hiveRoot, args, context.cwd);
      return text(r.text, !r.ok);
    }
    return text(`Unknown tool: ${toolName}`, true);
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
}
