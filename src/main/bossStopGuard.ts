import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ASK_PHRASES = new RegExp(
  String.raw`\b(your call|let me know|do you want|want me to|should i|would you like|if you'?d rather|if you prefer)\b`
  + String.raw`|\bi can\b[^.]*\binstead\b`
  + String.raw`|(?:^|[.!:;]\s+)[-*>\d.)\s]*(?:\*\*)?(?:tell me (which|whether|if|what)|say (so|if|which|whether))\b`,
  'i'
);
// Only treat an explicit recommendation that proposes a concrete change as
// an ask. Reports, completed work and direct instructions do not match this.
const CHANGE_RECOMMENDATION = /(?:\b(?:i recommend|we recommend|my recommendation is)\b|\brecommendation\s*:)[^\n.!?]{0,180}\b(?:add(?:ing)?|implement(?:ing)?|introduc(?:e|ing)|chang(?:e|ing)|mov(?:e|ing)|remov(?:e|ing)|require|hold|block|prevent|enforc(?:e|ing)|switch(?:ing)?|replace)\b/i;
// A UTC clock time or the word UTC in a reply to Lime: Lime reads America/Chicago (CST/CDT).
const UTC_CLOCK = /\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\s?Z\b|\bUTC\b/;
const CARD_ID = /`([a-z0-9][a-z0-9-]+)`/gi;
const CLOSED_QA = ['a', 'dismissedAt', 'movedToResultsAt', 'supersededBy'] as const;
// Require both a reported failure and an explicit proposed change. A quota
// status, a mention of a failure, or a suggestion on its own is insufficient.
const CAMP_FAILURE = /(?:^|[.!?]\s+)[\s*#-]*(?:Poke\s*Camp|Camp(?:(?:['’]s)?\s+[\w-]+){0,2})\s+(?:failed|refused|rejected|timed out|crashed|(?:does not|doesn['’]t) (?:start|load|run|work|deliver)|returned (?:an? error\b|[^.!?\n]*\bhit (?:your |the )?weekly limit))\b/im;
const CONCRETE_FIX = /\b(?:(?:proposed |suggested )?follow[- ]up\s*[:\u2013\u2014-]\s*|(?:the fix|the next step) is to\s+|I (?:recommend|propose) (?:we |to )?)(?:add|change|fix|route|retry|replace|handle|update|restore|use|fall back|prevent|remove)\b\s+\S/i;
const HELPER_WEEKLY_LIMIT = /\bhelper call\b[^.!?\n]*\bhit\s+Claude['’]s weekly limit\b/i;
const HELPER_PROVIDER_FIX = /\bI(?:['’]d| would)\b[^.!?\n]*\bhave (?:it|the helper) ask Camp to select a provider\b/i;
const REPORT_ONLY = /\b(?:report[- ]only|read[- ]only|only report|just (?:report|tell me|summarize)|no (?:new )?(?:cards|follow[- ]ups)|(?:do not|don['’]t|never|hold off on)\s+(?:file|filing|create|creating|open|opening|track|tracking|patch|patching|queue|queuing)\b)/i;
// A harness refusal named in a tool result or the prompt (inbox nudge), and a
// worker-reported test failure in the reply. Both are narrow on purpose.
const HARNESS_REFUSAL = /\btask-patch\b[^\n]{0,80}\b(?:refused|did not land)\b/i;
const REFUSAL_COVERED = /refus|did not land|rejected/i;
const TEST_FAILURE = /\b[1-9]\d*\s+(?:\w+\s+){0,2}?(?:failing|failed|failures?)\b|\b[1-9]\d*\s+(?:\w+\s+){0,2}tests?\s+(?:failed|failing)\b/i;
const TEST_FAILURE_RESOLVED = /\b(?:fixed|resolved|now pass(?:es|ing)?|green)\b/i;
// A failure stated without a count: "tests are failing", "the suite is red". "no tests failing" and "0 failing" are not failures.
const TEST_FAILURE_UNCOUNTED = /(?<!\b(?:no|not|none|zero|0)\s)\b(?:tests?|suite|specs?)\s+(?:are\s+|is\s+|were\s+)?(?:still\s+)?(?:failing|failed|red)\b/i;
const CARD_WRITE = /^(?:mcp__camp__|mcp_camp_)?(create_card|patch_card)$/;
const CARD_WRITE_DONE = /\b(?:created|patched|updated|filed)\b/i;
const CARD_WRITE_FAILED = /\b(?:fail\w*|error|refus\w*|reject\w*|not|could not|did not|no)\b/i;
// The user's own words: pasted blocks, fenced code, quoted lines and inbox message bodies are other people's text.
const PASTED_OR_INBOX_BLOCK = /<(pasted_content|inbox\w*|hive_message)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/g;

interface TranscriptBlock {
  type?: string;
  name?: string;
  id?: string;
  tool_use_id?: string;
  call_id?: string;
  input?: Record<string, unknown>;
  text?: string;
  content?: unknown;
  output?: unknown;
  is_error?: boolean;
  isError?: boolean;
  error?: unknown;
  step_index?: number;
}

interface TranscriptEntry {
  type?: string;
  content?: string;
  status?: string;
  step_index?: number;
  turn_id?: string;
  payload?: Record<string, unknown>;
  tool_calls?: Array<{ id?: string; call_id?: string; name?: string; args?: unknown }>;
  message?: {
    content?: string | TranscriptBlock[];
  };
}

interface BoardCard {
  id: string;
  title?: string;
  description?: string;
  notes?: string;
  status?: string;
  supersededBy?: unknown;
  humanQA?: unknown[];
}

function readBoard(hiveRoot: string): BoardCard[] | null {
  try {
    const { tasks } = JSON.parse(readFileSync(join(hiveRoot, 'tasks.json'), 'utf8'));
    return Array.isArray(tasks)
      ? tasks.filter((t): t is BoardCard => t && typeof t === 'object' && typeof t.id === 'string')
      : null;
  } catch {
    return null;
  }
}

function openAskCards(tasks: BoardCard[]): Set<string> {
  return new Set(tasks.filter((task) => task.status !== 'done' && Array.isArray(task.humanQA) && task.humanQA.some(
    (q) => q && typeof q === 'object' && !CLOSED_QA.some((k) => k in (q as Record<string, unknown>))
  )).map((task) => task.id));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidHumanQAAppend(value: unknown): boolean {
  if (isNonEmptyString(value)) return true;
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

const CAMP_ASK_TOOLS = new Set(['ask_lime', 'ask_human', 'create_card', 'patch_card']);

/** Antigravity wraps MCP calls: call_mcp_tool { ServerName, ToolName, Arguments }.
 *  Returns the inner Camp ask/card tool call, the block itself when unwrapped, or null. */
function unwrapCampCall(block: TranscriptBlock): { name: string; inp: Record<string, unknown> } | null {
  const name = block.name ?? '';
  const inp = block.input ?? {};
  if (name !== 'call_mcp_tool' && !name.endsWith('__call_mcp_tool')) return { name, inp };
  const server = unwrapJsonString(inp.ServerName);
  const tool = unwrapJsonString(inp.ToolName);
  if (server !== 'camp' || typeof tool !== 'string' || !CAMP_ASK_TOOLS.has(tool)) return null;
  return { name: tool, inp: parseInput(inp.Arguments) };
}

function wroteAsk(block: TranscriptBlock): boolean {
  const call = unwrapCampCall(block);
  if (!call) return false;
  const { name, inp } = call;
  if (name === 'Write') {
    const filePath = typeof inp.file_path === 'string' ? inp.file_path : '';
    if (!filePath.includes('/outbox/') && !filePath.includes('\\outbox\\')) return false;
    try {
      const content = typeof inp.content === 'string' ? inp.content : '';
      const parsed = JSON.parse(content) as { body?: Record<string, unknown> };
      return Boolean(parsed.body && typeof parsed.body === 'object' && 'humanQAAppend' in parsed.body);
    } catch {
      return false;
    }
  }
  if (name === 'Bash') {
    const cmd = typeof inp.command === 'string' ? inp.command : '';
    return cmd.includes('humanQAAppend') && cmd.includes('outbox');
  }
  if (
    name.startsWith('mcp__camp__') ||
    name.startsWith('mcp_camp_') ||
    name === 'ask_lime' ||
    name === 'ask_human' ||
    name === 'create_card' ||
    name === 'patch_card'
  ) {
    if ('humanQAAppend' in inp && isValidHumanQAAppend(inp.humanQAAppend)) return true;
    if (
      (name.endsWith('ask_lime') || name.endsWith('ask_human')) &&
      inp.kind !== 'result' &&
      (inp.kind === 'decision' || isNonEmptyString(inp.question_md) || isNonEmptyString(inp.question))
    ) {
      return true;
    }
    if (name.endsWith('create_card') && isNonEmptyString(inp.question_md)) return true;
    return false;
  }
  return false;
}

function isPrompt(entry: TranscriptEntry): boolean {
  if (entry.type === 'USER_INPUT') return true;
  const payload = entry.type === 'response_item' ? entry.payload : undefined;
  if (payload?.type === 'message' && payload.role === 'user') return true;
  if (entry.type !== 'user') return false;
  const content = entry.message?.content;
  if (typeof content === 'string') return true;
  if (Array.isArray(content)) {
    return !content.some((b) => b && typeof b === 'object' && b.type === 'tool_result');
  }
  return false;
}

function readTurn(transcriptPath: string): { prompt?: TranscriptEntry; entries: TranscriptEntry[] } {
  const entries: TranscriptEntry[] = [];
  const raw = readFileSync(transcriptPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as TranscriptEntry);
    } catch {
      // ignore malformed JSONL lines
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isPrompt(entries[i])) {
      const prompt = entries[i];
      // Keep the prompt as the boundary marker: Codex calls/text use turn_id,
      // while Claude and Antigravity append records after the latest user input.
      const turnId = prompt.turn_id ?? (prompt.payload?.turn_id as string | undefined);
      const matching = turnId ? entries.findIndex((e, j) => j > i && (e.turn_id ?? e.payload?.turn_id) === turnId) : -1;
      return { prompt, entries: entries.slice(matching >= 0 ? matching : i) };
    }
  }
  return { entries };
}

function promptText(prompt: TranscriptEntry): string {
  const content = prompt.payload?.content ?? prompt.message?.content ?? prompt.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => block?.text ?? '').join('\n');
}

function toolCalls(entry: TranscriptEntry): TranscriptBlock[] {
  if (entry.type === 'assistant') return blocks(entry, 'tool_use');
  if (entry.type === 'PLANNER_RESPONSE') {
    return (entry.tool_calls ?? []).map((c, i) => ({ type: 'tool_use', name: c.name, id: c.id ?? c.call_id ?? `agy:${entry.step_index ?? 0}:${i}`, input: parseInput(c.args), step_index: (entry.step_index ?? 0) + i + 1 }));
  }
  if (entry.type === 'response_item') {
    const p = entry.payload ?? {};
    if (['function_call', 'custom_tool_call', 'mcp_tool_call'].includes(String(p.type))) {
      return [{ type: 'tool_use', id: String(p.call_id ?? p.id ?? ''), name: String(p.name ?? ''), input: parseInput(p.arguments ?? p.input) }];
    }
  }
  return [];
}

function blocks(entry: TranscriptEntry, kind: string): TranscriptBlock[] {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && typeof b === 'object' && b.type === kind);
}

export function unwrapJsonString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== '{' && trimmed[0] !== '[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function parseInput(value: unknown): Record<string, unknown> {
  let obj: Record<string, unknown> | null = null;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    obj = value as Record<string, unknown>;
  } else if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  if (!obj) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = unwrapJsonString(v);
  return out;
}

function outputFailed(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(outputFailed);
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (o.ok === false || o.isError === true || o.is_error === true || o.error) return true;
    return outputFailed(o.content) || outputFailed(o.text) || outputFailed(o.structuredContent);
  }
  if (typeof value === 'string') {
    try {
      return outputFailed(JSON.parse(value));
    } catch {
      return /^(?:error|failed|rejected)(?:[:\s]|$)/i.test(value.trimStart());
    }
  }
  return false;
}

function successfulToolResults(entries: TranscriptEntry[]): Map<string, unknown> {
  const successful = new Map<string, unknown>();
  for (const entry of entries) {
    for (const result of blocks(entry, 'tool_result')) {
      const id = result.tool_use_id ?? result.call_id;
      if (id && !outputFailed(result)) successful.set(id, result.content);
    }
    if (entry.type === 'response_item') {
      const p = entry.payload ?? {};
      if (['function_call_output', 'custom_tool_call_output', 'mcp_tool_call_output'].includes(String(p.type))) {
        const id = String(p.call_id ?? p.id ?? '');
        if (id && !outputFailed(p) && !outputFailed(p.output)) successful.set(id, p.output);
      }
    }
  }
  // Antigravity stores calls in PLANNER_RESPONSE and their outcomes as later
  // GENERIC steps. Require a matching completed step and inspect its result.
  for (const entry of entries) if (entry.type === 'PLANNER_RESPONSE' && entry.status === 'DONE') {
    for (const call of toolCalls(entry)) {
      const result = entries.find((candidate) => candidate.type === 'GENERIC' && candidate.step_index === call.step_index);
      if (call.id && result?.status === 'DONE' && !outputFailed(result.content)) successful.set(call.id, result.content);
    }
  }
  return successful;
}

/** A plain-text result (Codex, Agy, Claude) that names the card and says it was created or patched, with no failure word. */
function plainCardWrite(text: string, cardId: string | undefined): boolean {
  if (!CARD_WRITE_DONE.test(text) || CARD_WRITE_FAILED.test(text)) return false;
  return cardId ? text.includes(cardId) : true;
}

function cardWriteAccepted(value: unknown, cardId?: string): boolean {
  const output = unwrapJsonString(value);
  if (typeof output === 'string') return plainCardWrite(output, cardId);
  if (Array.isArray(output)) return output.some((item) => cardWriteAccepted(item, cardId));
  if (!output || typeof output !== 'object') return false;
  const body = output as Record<string, unknown>;
  return body.ok === true || cardWriteAccepted(body.structuredContent, cardId)
    || cardWriteAccepted(body.content, cardId) || cardWriteAccepted(body.text, cardId);
}

function cardIdOf(input: Record<string, unknown> | undefined): string | undefined {
  return typeof input?.id === 'string' ? input.id : undefined;
}

function userOwnWords(prompt: string): string {
  return prompt
    .replace(PASTED_OR_INBOX_BLOCK, '')
    .replace(/```[\s\S]*?```/g, '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*>/.test(line) && !/"body"\s*:/i.test(line))
    .join('\n');
}

function filedFollowup(call: TranscriptBlock, results: Map<string, unknown>, open: Set<string>): boolean {
  const camp = unwrapCampCall(call);
  const kind = camp && CARD_WRITE.exec(camp.name)?.[1];
  if (!camp || !kind || !call.id || !cardWriteAccepted(results.get(call.id), cardIdOf(camp.inp))) return false;
  if (kind === 'create_card') return true;
  const patch = camp.inp;
  return typeof patch.id === 'string' && open.has(patch.id) && patch.status !== 'done' && !patch.supersededBy
    && ['title', 'description', 'notes', 'notesAppend', 'brief', 'briefAppend'].some((field) => isNonEmptyString(patch[field]));
}

function assistantTexts(entries: TranscriptEntry[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    if (entry.type === 'assistant') texts.push(...blocks(entry, 'text').map((b) => b.text ?? ''));
    if (entry.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string') texts.push(entry.content);
    if (entry.type === 'response_item' && (entry.payload?.type === 'agent_message'
      || (entry.payload?.type === 'message' && entry.payload.role === 'assistant'))) {
      const content = entry.payload.content;
      if (typeof content === 'string') texts.push(content);
      else if (typeof entry.payload.text === 'string') texts.push(entry.payload.text);
      else if (Array.isArray(content)) texts.push(...content.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object')).filter((b) => ['text', 'output_text'].includes(String(b.type))).map((b) => String(b.text ?? '')));
    }
  }
  return texts;
}

function findAsks(text: string, cardedIds: Set<string>): string[] {
  const stripped = text.replace(/```[\s\S]*?```/g, '');
  const found: string[] = [];
  for (const line of stripped.split(/\r?\n/)) {
    const bare = line.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, '').trim();
    if (!bare) continue;
    if (!(bare.endsWith('?') || ASK_PHRASES.test(bare))) continue;
    const ids = Array.from(line.matchAll(CARD_ID), (m) => m[1]);
    if (ids.some((c) => cardedIds.has(c))) continue;
    found.push(line.trim());
  }
  return found;
}

type StopBlock = { decision: 'block'; reason: string; continuationLimit?: number };

function checkAsk(reply: string, tasks: BoardCard[]): StopBlock | null {
  const openCards = openAskCards(tasks);
  const found = findAsks(reply, openCards);
  const uncardedRecommendations = findRecommendations(reply, openCards);
  found.push(...uncardedRecommendations.filter((line) => !found.includes(line)));
  if (found.length === 0) return null;

  const sample = found.slice(0, 3).map((q) => `    ${q}`).join('\n');
  return {
    decision: 'block',
    ...(uncardedRecommendations.length ? { continuationLimit: 1 } : {}),
    reason:
      'Your reply asks Lime something, but no ASK ME card was written this turn:\n'
      + sample
      + '\n\nEvery question for Lime goes on a card: send a task-patch with '
      + 'status blocked and humanQAAppend (short markdown, bold ask, options as bullets), '
      + 'then end with a pointer to the card id in backticks. If the question is already '
      + 'on a card from an earlier turn, name that card id in backticks on the same line.'
  };
}

function findRecommendations(text: string, openCards: Set<string>): string[] {
  const stripped = text.replace(/```[\s\S]*?```/g, '');
  const found: string[] = [];
  for (const line of stripped.split(/\r?\n/)) {
    const bare = line.replace(/`[^`]*`|"[^"]*"|“[^”]*”/g, '').trim();
    if (!bare || !CHANGE_RECOMMENDATION.test(bare)) continue;
    const ids = Array.from(line.matchAll(CARD_ID), (m) => m[1]);
    if (ids.some((id) => openCards.has(id))) continue;
    found.push(line.trim());
  }
  return found;
}

/** Check the Boss's reply at the shared Stop boundary, giving ASK ME precedence. */
export function checkBossStopGuard(opts: {
  hiveRoot: string | null | undefined;
  transcriptPath?: string;
  lastAssistantMessage?: string;
}): StopBlock | null {
  const { hiveRoot, transcriptPath, lastAssistantMessage } = opts;
  if (!hiveRoot || !transcriptPath || !existsSync(transcriptPath)) return null;

  let turn: ReturnType<typeof readTurn>;
  try {
    turn = readTurn(transcriptPath);
  } catch {
    return null;
  }

  const results = successfulToolResults(turn.entries);
  const calls = turn.entries.flatMap(toolCalls);
  const texts = lastAssistantMessage ? [lastAssistantMessage] : assistantTexts(turn.entries);
  const tasks = readBoard(hiveRoot);
  if (!calls.some((b) => b.id && results.has(b.id) && wroteAsk(b))) {
    // Only the latest assistant message: earlier text was already judged on a
    // prior Stop attempt and must not be re-flagged on retries.
    const ask = checkAsk(texts.filter((t) => t.trim()).at(-1) ?? '', tasks ?? []);
    if (ask) return ask;
  }

  const utc = checkUtcTime(texts.filter((t) => t.trim()).at(-1) ?? '');
  if (utc) return utc;

  if (!tasks || !turn.prompt || REPORT_ONLY.test(userOwnWords(promptText(turn.prompt)))) return null;
  const reply = (texts.filter((t) => t.trim()).at(-1) ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/^\s*>[^\r\n]*/gm, '')
    .replace(/\*\*/g, '');
  const open = new Set(tasks.filter((t) => ['todo', 'doing', 'blocked'].includes(t.status ?? '') && !t.supersededBy).map((t) => t.id));
  return checkCampFollowup(reply, tasks, open, calls, results)
    ?? checkBugProgress(reply, tasks, open, calls, results, turn);
}

/** Whether a reply quotes a UTC clock time ("15:43Z") or says UTC; code spans and quoted lines are other people's text. */
export function replyUsesUtcTime(reply: string): boolean {
  const bare = reply.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').replace(/^\s*>[^\r\n]*/gm, '');
  return UTC_CLOCK.test(bare);
}

function checkUtcTime(reply: string): StopBlock | null {
  if (!replyUsesUtcTime(reply)) return null;
  return {
    decision: 'block',
    continuationLimit: 1,
    reason: 'Your reply gives a time in UTC ("15:43Z" or "UTC"). Lime reads America/Chicago: restate every time as CST/CDT '
      + '(e.g. "09:43 CST", "Dec 7 09:43 CST"). The mail created_local, card-note stamps and my-tasks.md already carry CST; use those, not the ISO field.'
  };
}

function checkCampFollowup(
  reply: string, _tasks: BoardCard[], open: Set<string>, calls: TranscriptBlock[], results: Map<string, unknown>
): StopBlock | null {
  const campFailure = CAMP_FAILURE.test(reply);
  const helperWeeklyLimit = HELPER_WEEKLY_LIMIT.test(reply);
  if (!campFailure && !helperWeeklyLimit) return null;
  const hasUntrackedFix = reply.split(/\r?\n/).some((line) => {
    const fix = (campFailure ? CONCRETE_FIX.exec(line) : null)
      ?? (helperWeeklyLimit ? HELPER_PROVIDER_FIX.exec(line) : null);
    return fix && !Array.from(line.slice(fix.index).matchAll(CARD_ID)).some((m) => open.has(m[1]));
  });
  if (!hasUntrackedFix || calls.some((call) => filedFollowup(call, results, open))) return null;

  return {
    decision: 'block',
    // One continuation even when the provider omits the Stop re-entry flag.
    continuationLimit: 1,
    reason: 'Your reply reports a Camp failure and proposes a fix. Check the board for an open card covering the fix. '
      + 'If one exists, cite its id in backticks next to the follow-up, using patch_card to add missing details. '
      + 'Otherwise use create_card (or a task-create to the harness outbox) and cite the new id. '
      + 'A Camp problem that lost no work, blocked no merge and cost Lime no time gets no card: say so in one line. '
      + 'Honor any user scope limit and leave closed cards closed.'
  };
}

function flattenText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenText).join('\n');
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return [o.text, o.content, o.output, o.error].map(flattenText).join('\n');
  }
  return '';
}

/** Tool-result texts of the turn, each with the id of the call it answers when the transcript links them. */
function toolResultTexts(entries: TranscriptEntry[]): { text: string; callId?: string }[] {
  const out: { text: string; callId?: string }[] = [];
  for (const entry of entries) {
    for (const r of blocks(entry, 'tool_result')) out.push({ text: flattenText(r.content), callId: r.tool_use_id ?? r.call_id });
    const p = entry.payload;
    if (entry.type === 'response_item' && p && ['function_call_output', 'custom_tool_call_output', 'mcp_tool_call_output'].includes(String(p.type))) {
      out.push({ text: flattenText(p.output), callId: String(p.call_id ?? p.id ?? '') || undefined });
    }
    if (entry.type === 'GENERIC') out.push({ text: flattenText(entry.content) });
  }
  return out;
}

/** The card a call writes to (Camp card tool or outbox task-create/task-patch); closing or superseding it is not a write. */
function cardWriteTarget(call: TranscriptBlock, results: Map<string, unknown>): { id: string; accepted: boolean } | null {
  const camp = unwrapCampCall(call);
  let body: Record<string, unknown> | undefined;
  let accepted = false;
  if (camp && CARD_WRITE.test(camp.name)) {
    body = camp.inp;
    accepted = Boolean(call.id) && cardWriteAccepted(results.get(call.id!), cardIdOf(body));
  } else if (call.name === 'Write' && /[\\/]outbox[\\/]/.test(String(call.input?.file_path ?? ''))) {
    try {
      const msg = JSON.parse(String(call.input?.content ?? '')) as { act?: string; body?: Record<string, unknown> };
      if (msg.act === 'task-create' || msg.act === 'task-patch') body = msg.body;
    } catch { /* not a card file */ }
    accepted = Boolean(call.id) && results.has(call.id!);
  }
  if (!body || typeof body.id !== 'string' || body.status === 'done' || body.supersededBy) return null;
  return { id: body.id, accepted };
}

/**
 * A refusal the same turn corrected is no defect: the refused write (or a card
 * the refusal text names) got an accepted write later in the turn.
 */
function selfCorrected(refusal: { text: string; callId?: string }, calls: TranscriptBlock[], results: Map<string, unknown>): boolean {
  const at = refusal.callId ? calls.findIndex((c) => c.id === refusal.callId) : -1;
  const refusedId = at >= 0 ? cardWriteTarget(calls[at], results)?.id : undefined;
  return calls.slice(at + 1).some((c) => {
    const w = cardWriteTarget(c, results);
    return Boolean(w?.accepted) && (w!.id === refusedId || refusal.text.includes(w!.id));
  });
}

/** Inputs of the card writes that landed this turn: Camp card tools or an outbox task-create/task-patch file. */
function acceptedFilings(calls: TranscriptBlock[], results: Map<string, unknown>, open: Set<string>): string[] {
  const filed: string[] = [];
  for (const call of calls) {
    if (!call.id || !results.has(call.id)) continue;
    const input = JSON.stringify(call.input ?? {});
    if (filedFollowup(call, results, open)) { filed.push(input); continue; }
    if (call.name !== 'Write') continue;
    const filePath = typeof call.input?.file_path === 'string' ? call.input.file_path : '';
    if (!/[\\/]outbox[\\/]/.test(filePath)) continue;
    try {
      const msg = JSON.parse(String(call.input?.content ?? '')) as { act?: string; body?: Record<string, unknown> };
      if (msg.act === 'task-create' || (msg.act === 'task-patch' && msg.body?.status !== 'done' && !msg.body?.supersededBy)) filed.push(input);
    } catch { /* not a card file */ }
  }
  return filed;
}

/** Whether a reply line reports a test failure nobody has resolved. A line is judged clause by clause (split on ; and ,):
 *  a failure clause is cancelled by the next clause only when that one names a fix and carries no count of its own, so
 *  "3 failed; 2 others fixed" still reports 3 failures while "3 failed, now fixed" does not. */
export function replyReportsTestFailure(reply: string): boolean {
  return reply.split(/\r?\n/).some((line) => {
    const clauses = line.split(/[;,]/);
    return clauses.some((clause, i) => {
      if (!TEST_FAILURE.test(clause) && !TEST_FAILURE_UNCOUNTED.test(clause)) return false;
      if (TEST_FAILURE_RESOLVED.test(clause)) return false;
      const next = clauses[i + 1];
      return !(next !== undefined && TEST_FAILURE_RESOLVED.test(next) && !/\d/.test(next));
    });
  });
}

function checkBugProgress(
  reply: string, tasks: BoardCard[], open: Set<string>, calls: TranscriptBlock[],
  results: Map<string, unknown>, turn: ReturnType<typeof readTurn>
): StopBlock | null {
  const refusal = [...toolResultTexts(turn.entries), { text: turn.prompt ? promptText(turn.prompt) : '' }]
    .some((r) => HARNESS_REFUSAL.test(r.text) && !selfCorrected(r, calls, results));
  const testFailure = replyReportsTestFailure(reply);
  if (!refusal && !testFailure) return null;

  const filings = acceptedFilings(calls, results, open);
  const cited = Array.from(reply.matchAll(CARD_ID), (m) => m[1]).filter((id) => open.has(id));
  if (testFailure && (filings.length || cited.length)) return null;
  if (refusal) {
    // A workaround card does not count; the defect itself needs a card that names the refusal.
    const citedCovers = cited.some((id) => {
      const card = tasks.find((t) => t.id === id);
      // Notes say "refused" in passing on many cards; only the title and description say what a card is about.
      return REFUSAL_COVERED.test(`${card?.title ?? ''} ${card?.description ?? ''}`);
    });
    if (filings.some((f) => REFUSAL_COVERED.test(f)) || citedCovers) {
      if (!testFailure) return null;
    } else {
      return bugBlock('a harness refusal');
    }
  }
  return testFailure ? bugBlock('failing tests') : null;
}

function bugBlock(what: string): StopBlock {
  return {
    decision: 'block',
    continuationLimit: 1,
    reason: `This turn named ${what} with no forward progress. Create a card for the defect itself `
      + '(create_card, or task-create to the outbox) or cite an open card that covers it in backticks. '
      + 'A workaround card does not count. A Camp problem that lost no work, blocked no merge and cost Lime no time gets no card: say so in one line.'
  };
}
