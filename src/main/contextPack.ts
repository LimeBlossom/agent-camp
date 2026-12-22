import * as fs from 'node:fs';
import * as path from 'node:path';
import { AGENT_GUARDS, type GuardId } from './agentGuard';
import { MEMORY_GUARD_ID, MEMORY_GUARD_PROMPT_LINE } from './memoryGuard';
import { VISUAL_CHECK_TIERS, WORK_KINDS } from '../shared/workKind';

/** Days of log.jsonl a guard's denial rate is measured over. */
export const CORE_RATE_WINDOW_DAYS = 14;
/** Floor-wide denials per day at which a guard's promptLine joins every worker's core. Each denial
 *  resends a worker's whole context (about 0.65% of Codex's 5h window); below this rate the line
 *  costs more in every call's prefix than the denials it would prevent. */
export const CORE_DENIAL_THRESHOLD = 0.5;
/** Characters the core may hold: under the 12.5k-char role prompt measured 2026-11-29. */
export const CORE_CAP = 12_000;

export const CONTEXT_MANIFEST_FILE = 'context-manifest.json';

/** The protocol a worker needs every call, used when the caller has no fuller protocol text. */
export const CORE_PROTOCOL_ESSENTIALS = [
  'HIVE PROTOCOL: read your memory.md at the start; your card, messages and branch state arrive in the first prompt, so do not re-read them; never reread inbox/.done; file routine inbox mail with `hive-ack <id>...`, and action-required notices with `hive-ack <id> --action "..."`.',
  'Tell another agent something with the camp tool inform {to, subject, body}; change your card with patch_my_card. tasks.json is read-only.',
  'At the end of a task update memory.md, then call finish_card once: it commits, writes your brief, sends the Boss your done and files the card\'s inbox notices.'
].join('\n');

const DAY_MS = 86_400_000;

/** Every guard whose denial rate can put its rule in the core: the agent guards plus the memory.md guard. */
export type CoreGuardId = GuardId | typeof MEMORY_GUARD_ID;
export const CORE_GUARDS: Record<CoreGuardId, { promptLine: string; reason: RegExp }> = {
  ...AGENT_GUARDS,
  [MEMORY_GUARD_ID]: { promptLine: MEMORY_GUARD_PROMPT_LINE, reason: /^Denied by Camp: a shell command naming memory\.md/ }
};

export interface GuardLogEntry { kind?: unknown; ts?: unknown; guard?: unknown; reason?: unknown }

function entryMs(ts: unknown): number {
  if (typeof ts === 'number') return ts;
  if (typeof ts === 'string') return Date.parse(ts);
  return NaN;
}

function guardOf(e: GuardLogEntry): CoreGuardId | undefined {
  if (typeof e.guard === 'string' && Object.hasOwn(CORE_GUARDS, e.guard)) return e.guard as CoreGuardId;
  if (e.guard != null || typeof e.reason !== 'string') return undefined;
  const reason = e.reason;
  return (Object.keys(CORE_GUARDS) as CoreGuardId[]).find((id) => CORE_GUARDS[id].reason.test(reason));
}

/** Denials per day by guard over the last CORE_RATE_WINDOW_DAYS. */
export function guardDenialRates(log: Iterable<GuardLogEntry>, nowMs: number): Partial<Record<CoreGuardId, number>> {
  const from = nowMs - CORE_RATE_WINDOW_DAYS * DAY_MS;
  const counts: Partial<Record<CoreGuardId, number>> = {};
  for (const e of log) {
    if (e?.kind !== 'guard-deny') continue;
    const ms = entryMs(e.ts);
    if (!(ms >= from && ms <= nowMs)) continue;
    const id = guardOf(e);
    if (id) counts[id] = (counts[id] ?? 0) + 1;
  }
  const rates: Partial<Record<CoreGuardId, number>> = {};
  for (const [id, n] of Object.entries(counts) as Array<[CoreGuardId, number]>) rates[id] = n / CORE_RATE_WINDOW_DAYS;
  return rates;
}

/** guard-deny entries from a log.jsonl, skipping every other line unparsed. */
export function readGuardDenials(logPath: string): GuardLogEntry[] {
  let text: string;
  try { text = fs.readFileSync(logPath, 'utf8'); } catch { return []; }
  const out: GuardLogEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"guard-deny"')) continue;
    try { out.push(JSON.parse(line) as GuardLogEntry); } catch { /* a torn line */ }
  }
  return out;
}

/** The worker core: protocol, the promptLine of every guard firing at or above the threshold, VISUAL_CHECK_TIERS. */
export function buildCore(opts: { rates: Partial<Record<string, number>>; protocol?: string }): string {
  const lines = (Object.keys(CORE_GUARDS) as CoreGuardId[])
    .filter((id) => (opts.rates[id] ?? 0) >= CORE_DENIAL_THRESHOLD)
    .map((id) => `- ${CORE_GUARDS[id].promptLine}`);
  return [
    opts.protocol ?? CORE_PROTOCOL_ESSENTIALS,
    lines.length ? `GUARDED (a denied command still costs a model call):\n${lines.join('\n')}` : '',
    VISUAL_CHECK_TIERS
  ].filter(Boolean).join('\n');
}

/** What one work kind's worker gets: memory pointers, skills, custom agent types, MCP servers
 *  and extra built-in tools to deny (card 2472). */
export interface KindLayer { memory: string[]; skills: string[]; agents: string[]; mcp: string[]; disallowedTools: string[] }
export interface ContextManifest { kinds: Record<string, KindLayer>; omit: KindLayer }

const LAYER_LISTS = ['memory', 'skills', 'agents', 'mcp', 'disallowedTools'] as const;
const emptyLayer = (): KindLayer => ({ memory: [], skills: [], agents: [], mcp: [], disallowedTools: [] });

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? v as string[] : undefined;

function layerOf(v: unknown): KindLayer | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const layer = emptyLayer();
  for (const key of LAYER_LISTS) {
    const list = o[key] === undefined ? [] : strings(o[key]);
    if (!list) return undefined;
    layer[key] = list;
  }
  return layer;
}

/** `<hive>/context-manifest.json`, validated. Throws, naming the file, when it is missing or malformed. */
export function readContextManifest(hiveRoot: string): ContextManifest {
  const file = path.join(hiveRoot, CONTEXT_MANIFEST_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is missing or not JSON (${(e as Error).message}); every worker's kind layer comes from it.`);
  }
  const o = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  const kindsIn = o.kinds && typeof o.kinds === 'object' ? o.kinds as Record<string, unknown> : undefined;
  if (!kindsIn) throw new Error(`${file} needs a "kinds" object mapping work kinds to {memory, skills}.`);
  const kinds: Record<string, KindLayer> = {};
  for (const [k, v] of Object.entries(kindsIn)) {
    const layer = layerOf(v);
    if (!layer) throw new Error(`${file}: kind "${k}" must be {${LAYER_LISTS.join(', ')}} string lists.`);
    kinds[k] = layer;
  }
  const omit = o.omit === undefined ? emptyLayer() : layerOf(o.omit);
  if (!omit) throw new Error(`${file}: "omit" must be {${LAYER_LISTS.join(', ')}} string lists.`);
  return { kinds, omit };
}

/** The layer for a work kind; a missing, unknown or untagged kind gets the code layer. */
export function kindLayer(manifest: ContextManifest, kind: string | null | undefined): KindLayer {
  const tagged = typeof kind === 'string' && Object.hasOwn(manifest.kinds, kind) ? manifest.kinds[kind] : undefined;
  return tagged ?? manifest.kinds.code ?? emptyLayer();
}

/** Problems that make the manifest drift from what exists: an untagged skill or memory file, a
 *  name the manifest lists that does not exist, a kind that is not a WORK_KIND, no code layer. */
export function manifestLint(manifest: ContextManifest, have: { skills: string[]; memory: string[]; agents?: string[] }): string[] {
  const problems: string[] = [];
  if (!manifest.kinds.code) problems.push(`${CONTEXT_MANIFEST_FILE} has no "code" kind; code is every kind's fallback.`);
  for (const k of Object.keys(manifest.kinds)) {
    if (!(WORK_KINDS as readonly string[]).includes(k)) problems.push(`${CONTEXT_MANIFEST_FILE}: kind "${k}" is not a work kind (${WORK_KINDS.join(', ')}).`);
  }
  const layers = [...Object.values(manifest.kinds), manifest.omit];
  const noun = { skills: 'skill', memory: 'memory file', agents: 'agent' } as const;
  for (const what of ['skills', 'memory', 'agents'] as const) {
    const present = have[what];
    if (!present) continue;
    const named = new Set(layers.flatMap((l) => l[what]));
    const exists = new Set(present);
    for (const n of present) if (!named.has(n)) problems.push(`${noun[what]} "${n}" is in no kind and not omitted in ${CONTEXT_MANIFEST_FILE}.`);
    for (const n of named) if (!exists.has(n)) problems.push(`${CONTEXT_MANIFEST_FILE} names ${noun[what]} "${n}", which does not exist.`);
  }
  return problems;
}

/** Hive file holding the lint problems the Boss has already been mailed. */
export const MANIFEST_LINT_MAILED_FILE = 'manifest-lint-mailed.json';

/** Lint problems the Boss has not been mailed yet. `mailed` is what to store: the problems present now, so
 *  one that is fixed and later comes back is mailed again. */
export function manifestLintToMail(problems: string[], alreadyMailed: string[]): { fresh: string[]; mailed: string[] } {
  const before = new Set(alreadyMailed);
  return { fresh: problems.filter((p) => !before.has(p)), mailed: [...problems] };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The line names the file as a whole token: a link target or a bare file name. */
const namesFile = (line: string, file: string): boolean => new RegExp(`(^|[^\\w.-])${escapeRe(file)}($|[^\\w.-])`).test(line);

/** The MEMORY.md index list lines that name these files, in index order. The index mixes three
 *  forms: `- [f](f) - what`, `- **what**: f` and `- f - what` (card 2472 rework). */
export function memoryLines(indexText: string, files: string[]): string[] {
  return indexText.split('\n').filter((l) => /^\s*- /.test(l) && files.some((f) => namesFile(l, f)));
}

/** Characters one MEMORY pointer line may hold; a longer one is cut with an ellipsis. */
export const MEMORY_POINTER_CAP = 120;

/** One index line as a short pointer, `- <file>: <what it covers>`: the link's text and target
 *  are the same file name, and bold markup costs characters the model does not need (card 2472). */
export function memoryPointer(line: string): string {
  const link = /\[([^\]]*)\]\(([^)]+)\)/.exec(line);
  const bare = link ? null : /(^|[^\w.-])([\w.-]+\.md)(?=$|[^\w.-])/.exec(line);
  if (!link && !bare) return line;
  const file = link ? link[2] : bare![2];
  const at = link ? link.index : bare!.index + bare![1].length;
  const cut = link ? link[0].length : file.length;
  const label = link && link[1] !== link[2] ? link[1] : '';
  const rest = (line.slice(0, at) + label + line.slice(at + cut))
    .replace(/^\s*-\s*/, '').replace(/\*\*/g, '').replace(/\s*[:\-]\s*$/, '').replace(/^\s*[:\-]\s*/, '').trim();
  const out = rest ? `- ${file}: ${rest}` : `- ${file}`;
  return out.length > MEMORY_POINTER_CAP ? `${out.slice(0, MEMORY_POINTER_CAP - 1).trimEnd()}…` : out;
}

/** The pack in two parts. `shared` is core then the volatile text, and is byte-identical for every
 *  worker given the same core and volatile; `pointers` is the kind layer's memory block, which differs per card.
 *  The two together never exceed WORKER_PACK_CAP unless core plus volatile alone do: pointers are dropped from
 *  the end (and one line counts them); only that unfixable case calls onOverCap.
 *  Skills are filtered in each engine's native catalog, never pasted here. */
export function buildPackParts(opts: { core: string; layer: KindLayer; memoryIndex: string; memoryDir?: string; volatile?: string; onOverCap?: (chars: number) => void }): { shared: string; pointers: string } {
  const lines = memoryLines(opts.memoryIndex, opts.layer.memory).map(memoryPointer);
  const where = opts.memoryDir ?? 'the global memory folder';
  const block = (kept: string[]): string => {
    const left = lines.length - kept.length;
    const leftOut = left ? [`- ${left} more pointer${left === 1 ? '' : 's'} left out to fit the pack; MEMORY.md in ${where} lists them.`] : [];
    return `MEMORY for this step (${where}; read a file when its line applies):\n${[...kept, ...leftOut].join('\n')}`;
  };
  const volatile = opts.volatile?.trim() ?? '';
  const size = (memory: string): number => [opts.core, memory, volatile].filter(Boolean).join('\n\n').length;
  let pointers = lines.length ? block(lines) : '';
  // The core and volatile text are never cut; the pointers give way from the end.
  for (let kept = lines.length - 1; size(pointers) > WORKER_PACK_CAP && lines.length && kept >= -1; kept--) {
    pointers = kept >= 0 ? block(lines.slice(0, kept)) : '';
  }
  if (size(pointers) > WORKER_PACK_CAP) opts.onOverCap?.(size(pointers));
  return { shared: [opts.core, volatile].filter(Boolean).join('\n\n'), pointers };
}

/** Core first, then the kind layer's memory lines, then volatile text, so the cached prefix holds. */
export function buildPack(opts: Parameters<typeof buildPackParts>[0]): string {
  const { pointers } = buildPackParts(opts);
  return [opts.core, pointers, opts.volatile?.trim() ?? ''].filter(Boolean).join('\n\n');
}

/** Claude `skillOverrides` turning off every skill the layer does not tag. */
export function claudeSkillOverrides(layer: KindLayer, allSkills: string[]): Record<string, 'off'> {
  const keep = new Set(layer.skills);
  return Object.fromEntries(allSkills.filter((s) => !keep.has(s)).map((s) => [s, 'off' as const]));
}

/** Skill folder names (each holding a SKILL.md) under a skills dir. */
export function skillNames(skillsDir: string): string[] {
  try {
    return fs.readdirSync(skillsDir).filter((n) => fs.existsSync(path.join(skillsDir, n, 'SKILL.md'))).sort();
  } catch { return []; }
}

/** Memory file names in a memory dir, the MEMORY.md index excluded. */
export function memoryFileNames(memoryDir: string): string[] {
  try {
    return fs.readdirSync(memoryDir).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').sort();
  } catch { return []; }
}


/** Built-in skills no worker step uses; off for every worker unless its layer tags them (card 2472).
 *  Never add 'workflow-authoring': measured 2026-12-19, with it off and the Workflow tool allowed the
 *  first request grows by 6,550 tokens. */
export const BUILTIN_SKILLS_OFF = ['dataviz', 'claude-api', 'claude-approvals', 'update-config', 'code-review'] as const;

/** The override key of a claude.ai-synced skill. */
export const SYNCED_SKILL_PREFIX = 'anthropic-skills:';

/** claudeSkillOverrides over the user's skills, plus BUILTIN_SKILLS_OFF and every claude.ai-synced
 *  skill (`syncedSkills`, bare names); a name the layer tags, bare or prefixed, stays on. */
export function workerSkillOverrides(layer: KindLayer, userSkills: string[], syncedSkills: string[] = []): Record<string, 'off'> {
  const out = claudeSkillOverrides(layer, userSkills);
  const tagged = new Set(layer.skills);
  for (const s of BUILTIN_SKILLS_OFF) if (!tagged.has(s)) out[s] = 'off';
  for (const s of syncedSkills) {
    if (!tagged.has(s) && !tagged.has(SYNCED_SKILL_PREFIX + s)) out[SYNCED_SKILL_PREFIX + s] = 'off';
  }
  return out;
}

/** Interactive tools a headless worker never uses; every worker launch denies them. */
export const WORKER_BASE_DISALLOWED_TOOLS = ['Artifact', 'SendFeedback', 'AskUserQuestion', 'ScheduleWakeup', 'ReportFindings', 'Workflow'] as const;

/** Tools the agent jail makes useless: no network for web tools, no cron, no notebooks, and the
 *  card's clone is already the worktree. */
export const JAILED_USELESS_TOOLS = ['WebFetch', 'WebSearch', 'CronCreate', 'CronDelete', 'CronList', 'NotebookEdit', 'EnterWorktree'] as const;

/** Claude Code's built-in subagent types. One added upstream is listed to a network worker until it
 *  is named here. */
export const BUILTIN_AGENT_TYPES = ['claude', 'claude-code-guide', 'Explore', 'general-purpose', 'Plan', 'statusline-setup'] as const;

/** A worker's --disallowed-tools list. A layer that lists no agents loses the whole Agent tool (its
 *  type listing costs ~3k tokens; delegated reading goes through claude_helper), except on a network
 *  card: there the web-fetch agent type is how a page is read, so Agent stays and every other type,
 *  built-in or user, is hidden by name. Otherwise a user agent the layer does not list is hidden with
 *  an `Agent(<name>)` deny rule, Claude Code's supported way to keep a subagent type from a session. */
export function workerDisallowedTools(opts: { layer: KindLayer; userAgents: string[]; jailed: boolean; network?: boolean }): string[] {
  const keep = new Set(opts.layer.agents ?? []);
  const noAgents = keep.size === 0 && !opts.network;
  const hidden = keep.size === 0 ? [...BUILTIN_AGENT_TYPES, ...opts.userAgents] : opts.userAgents.filter((a) => !keep.has(a));
  const web = opts.network ? new Set(['WebFetch', 'WebSearch']) : new Set<string>();
  return [...new Set([
    ...WORKER_BASE_DISALLOWED_TOOLS,
    ...(opts.layer.disallowedTools ?? []),
    ...(noAgents ? ['Agent'] : hidden.map((a) => `Agent(${a})`)),
    ...(opts.jailed ? JAILED_USELESS_TOOLS : [])
  ])].filter((t) => !web.has(t));
}

/** A kind layer with nothing in it, for a worker whose card has no step kind. */
export const EMPTY_LAYER: KindLayer = { memory: [], skills: [], agents: [], mcp: [], disallowedTools: [] };

/** A Claude worker's per-agent MCP ids: its kind layer's plus its workspace-switched ones; with no
 *  layer (or the Boss) just the switched-on ones. */
export function workerAgentMcp<T extends string>(layer: KindLayer | null | undefined, allIds: readonly T[], switchedOn: T[]): T[] {
  if (!layer) return switchedOn;
  return Object.keys(workerMcpServers(layer, Object.fromEntries(allIds.map((id) => [id, true])), switchedOn)) as T[];
}

/** Launched MCP server names with the agent's own switched-on servers first, as the TOOLS line lists them. */
export function agentServersFirst(agentMcp: string[], launched: string[]): string[] {
  return [...new Set([...agentMcp.filter((id) => launched.includes(id)), ...launched])];
}

/** Only the MCP servers the layer lists. */
export function workerMcpServers<T>(layer: KindLayer, servers: Record<string, T>, switchedOn: Iterable<string> = []): Record<string, T> {
  // The agent's own workspace switch is the human's explicit choice, so it wins over the kind default.
  const keep = new Set([...(layer.mcp ?? []), ...switchedOn]);
  return Object.fromEntries(Object.entries(servers).filter(([name]) => keep.has(name)));
}

/** Characters the SUBAGENTS pack line may hold (was 4.3k chars across the section, 2026-12-08). */
export const SUBAGENTS_LINE_CAP = 450;

/** The SUBAGENTS rule plus one line of how, per engine. */
export function subagentsLine(engine: 'claude' | 'codex'): string {
  const rule = 'SUBAGENTS: keep your context small; hand bulk reading (file or log sweeps, broad greps, long docs, test runs reported verbatim) to a helper and take back only its conclusion. Keep the judgment, edits and final check yourself.';
  // Card 2479: both engines hand bulk reading to the cheap-model helper; Codex subagents are off.
  const how = 'How: the `claude_helper` tool (camp_helper MCP; mode "run" for test suites); it cannot edit and sees none of your chat, so give it a self-contained task.';
  return `${rule}\n${engine === 'codex' ? `${how} Codex subagents are off for you.` : how}`;
}

/** Characters the whole worker pack (core, SUBAGENTS, kind memory lines, volatile text) may hold.
 *  Was 17k measured 2026-12-08. The largest real launch measured 2026-12-15 is about 14.3k: core with
 *  Unity, network and knowledge-graph text 11.5k, 27 code-kind memory pointers 2.5k, a PRIOR ASSIGNEE line. */
export const WORKER_PACK_CAP = 14_500;

/** The user's custom agent types (`*.md` files in an agents dir). */
export function agentNames(agentsDir: string): string[] {
  try {
    return fs.readdirSync(agentsDir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)).sort();
  } catch { return []; }
}
