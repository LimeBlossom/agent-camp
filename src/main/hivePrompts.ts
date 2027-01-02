// HiveManager: injected prompt, start prompt, start packet and tools line.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { BUNDLED_MESSAGE_TEMPLATES, renderMessageTemplate } from './messageTemplates';
import { BOSS_DECIDER_LANE_TEXT, DISPATCHER_PROMPT_TEXT } from '../shared/bossLane';
import { DEFAULT_APP_TITLE } from '../shared/themePack';
import type { ExplorationCard, ExplorationResult } from './cardExploration';
import { MEMORY_DIGEST_CAP, type StartWork, type WakeTask, dormantWakeReason, mailedCardId, ownedStartCards, putPickedFirst, sessionCards, startNamedMessageIds, startPromptText, startTaskOf, tasksOf } from '../shared/dormantWake';
import type { NudgeCard } from './todoNudge';
import { campToolCall, campToolEngine } from '../shared/campToolCall';
import { type StartPacket, cardWorkingText, sendBackHistoryText } from '../shared/startPacket';
import { VISUAL_CHECK_TIERS } from '../shared/workKind';
import { agentToolsLine, codexFeatureEnabled, codexMcpServerNames, codexWebSearchMode, enabledAgentMcp } from '../shared/agentMcp';
import { artifactBriefLine } from './artifactCard';
import { brandTitle } from './themePacks';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { gatherBranchState } from './startPacketGit';
import { hiveScratchRoot } from './workspacePaths';

/** Card 4406: only a worker holding an open libvirt card sees this; Camp serves it, the worker never holds the socket. */
const LIBVIRT_PROMPT = 'LIBVIRT: the win11 VM only, through Camp. Write libvirt-requests/<id>.json in your agent folder: {"op":"start|shutdown|destroy|setmem|exec|pull|screenshot|signin"} (setmem: mib, max?; exec: path, args; pull: guestPath); the answer lands in libvirt-results/<id>.json. Nothing else: no define, devices, other domains or socket.';
import { homedir } from 'node:os';
import { isClaudeProvider } from '../shared/agentProvider';
import { join } from 'node:path';
import { resolveGodName } from '../shared/godIdentity';
import { skillNames, subagentsLine as workerSubagentsLine } from './contextPack';
import { taskCardHowToBoss, taskPatchHowTo } from './taskPatch';
import { trimMemoryFile } from './memoryTrim';
import { unityPromptText, unityResultsBase } from './unityBroker';
import { withoutOpenCards } from './handoff';
import { ESCALATE_CLAIM, REWORK_CLAIM, SEND_BACK_CAP_CLAIM, TESTS_FIRST_PROMPT_TEXT, takeHandoff, type AgentMeta, type HiveTask } from './hiveTypes';
import { codexFeatureListing } from './hiveDocs';
import { NEXT_CARD_CLAIM, CARD_START_CLAIM } from './todoNudge';
import { ACK_CLAIM } from './hiveAck';
import { SEND_ACTS_CLAIM, WORK_AS_CARD_CLAIM } from '../shared/workMail';
import { TESTS_READY_CLAIM } from './testsCheckpoint';
import { CLOSE_CLAIM, NET_HIGHER_CLAIM, UNCOVERED_CLAIM, UNJUDGED_CLAIM } from './taskPatchGates';
import { APPROVED_MERGE_CLAIM } from './approvedMerge';
import { MERGE_FALSE_CLAIM } from './harnessFfMerge';
import { ACCEPT_CLAIM, LEFTOVERS_CLAIM } from './hiveReview';
import { SEND_BACK_POOL_CLAIM } from './hiveRework';
import type { HiveManager } from './hive';



/** The inbox rules every prompt path carries (the nudge text no longer does). */
export function inboxRules(isGod: boolean | undefined): string {
  return `${ACK_CLAIM} Your inbox directory is authoritative: work everything still pending in it. A message id a nudge names that is already in inbox/.done/ was handled on an earlier turn, so ignore it. ${isGod ? 'Act autonomously, and never message yourself: only ask the human (the ASK ME board) if you genuinely need a decision.' : 'Act autonomously. Only message the Boss ("to":"boss") if you genuinely need a decision.'}`;
}

/** Kill the proxy sidecar for an agent, if any. Idempotent; never throws. */
export function stopProxyBridge(this: HiveManager, agentId: string): void {
  const child = this.proxyChildren.get(agentId);
  if (!child) return;
  this.proxyChildren.delete(agentId);
  try { child.kill(); } catch { /* already gone */ }
}



/** Kill every live proxy sidecar (app quit). Best-effort. */
export function stopAllProxyBridges(this: HiveManager): void {
  for (const id of [...this.proxyChildren.keys()]) this.stopProxyBridge(id);
}



/**
 * Drain an agent's inbox for the Stop hook. Returns whether to block-to-continue
 * and the message text to feed back. Uses the per-agent cursor so a message is
 * surfaced exactly once (no infinite loop).
 */
export function drainForStop(this: HiveManager, agentId: string): { block: boolean; reason?: string } {
  const dir = this.agentDir(agentId);
  if (!existsSync(dir)) return { block: false };
  const cursorPath = join(dir, 'cursor.json');
  const cursor = this.readJson<{ lastProcessed: string | null }>(cursorPath, { lastProcessed: null });
  const fresh = this.inbox(agentId)
    .filter((m) => !cursor.lastProcessed || m.id > cursor.lastProcessed)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  if (fresh.length === 0) return { block: false };

  cursor.lastProcessed = fresh[fresh.length - 1].id;
  this.atomicWriteJson(cursorPath, cursor);
  this.appendLog({ kind: 'drain', agentId, count: fresh.length });

  const lines = fresh.map((m) => `- [from ${m.from}, ${m.act}] ${m.subject}: ${m.body}`).join('\n');
  // Native separators (join, not string-concatenated `/`) so a Windows agent is
  // handed a path its own shell/tools accept, not `C:\…\agents\god/inbox/`.
  const reason = renderMessageTemplate(this.root(), 'drainForStop', {
    count: fresh.length,
    lines,
    inboxDir: join(dir, 'inbox'),
    doneDir: join(dir, 'inbox', '.done')
  }, BUNDLED_MESSAGE_TEMPLATES.drainForStop);
  return { block: true, reason };
}



// — agent-facing text —

export function identityText(this: HiveManager, meta: AgentMeta): string {
  const caps = (meta.capabilities ?? []).join(', ') || '—';
  return [
    `# ${meta.name} (${meta.isGod ? 'boss' : meta.id})`,
    '',
    `- Role: ${meta.role ?? (meta.isGod ? 'orchestrator (boss)' : 'agent')}`,
    `- Capabilities: ${caps}`,
    `- Working directory: ${meta.cwd}`,
    meta.isGod ? '- You are the **Boss / orchestrator**. You run the floor — keep awareness of the whole team, delegate execution, and personally own only the important calls (decomposition, sign-offs, conflicts, integration), not the grunt work.' : '',
    meta.isGod ? '- Monitor the team with the `floor` camp tool; full command reference in `COMMANDS.md`. `claude agents` does NOT list your hive siblings.' : '',
    meta.isDispatcher ? '- You are **Pichu, the Dispatcher**. You keep the floor moving: assignment, card patches, nudges, stalls and the standup. Pikachu, the Boss, makes the decisions; escalate to it, never decide for it.' : '',
    meta.isGod || meta.isDispatcher ? '- Workers marked `dormant` in `fleet.json` are asleep until they have work (an assigned todo/doing task or direct mail starts them); `wake-requests/<agentId>.json` wakes one by id. Dormant is not stalled.' : '',
    ''
  ].filter(Boolean).join('\n');
}



/** The identity prompt's "tools you have" lines, read from what this spawn configured:
 *  the CLI's MCP servers (the agent's CODEX_HOME config for Codex, its own --mcp-config
 *  servers for Claude, agy's global config), Codex's native tools, the Unity broker and
 *  the skills the CLI can see. Best-effort: anything unreadable is left out. */
export async function toolsLineFor(this: HiveManager, meta: AgentMeta, codexHome?: string, claudeCatalog: string[] = [], claudeLaunched?: string[]): Promise<string> {
  const provider = meta.provider ?? 'claude';
  const entry = this.registry().agents[meta.id];
  const readText = (p: string): string => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
  const skillNames = (base: string): string[] => {
    try { return readdirSync(base).filter((n) => !n.startsWith('.') && existsSync(join(base, n, 'SKILL.md'))); } catch { return []; }
  };
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let mcpServers: string[] = [];
  let skills: string[] = [];
  let imageGeneration = false;
  let webSearch: string | null = null;
  if (provider === 'codex' && codexHome) {
    const cfg = readText(join(codexHome, 'config.toml'));
    mcpServers = codexMcpServerNames(cfg);
    webSearch = codexWebSearchMode(cfg);
    imageGeneration = codexFeatureEnabled(await codexFeatureListing(), 'image_generation');
    skills = skillNames(join(codexHome, 'skills'));
  } else if (isClaudeProvider(provider)) {
    // Every Claude agent starts with --strict-mcp-config, so only its own --mcp-config
    // servers load; the user's ~/.claude.json servers never reach it.
    mcpServers = claudeLaunched ?? [...new Set([...enabledAgentMcp(entry?.mcp), ...claudeCatalog])];
    skills = skillNames(join(claudeDir, 'skills'));
  } else if (provider === 'antigravity') {
    try { mcpServers = Object.keys(JSON.parse(readText(join(homedir(), '.gemini', 'config', 'mcp_config.json')) || '{}').mcpServers ?? {}); } catch { /* unreadable */ }
    // The per-user file holds the Boss's camp entry, which serves no other session.
    if (!meta.isGod && !meta.isDispatcher) mcpServers = mcpServers.filter((n) => n !== 'camp');
  }
  return agentToolsLine({ provider, imageGeneration, webSearch, mcpServers, unity: this.capabilitiesOf(meta.id).unity, skills });
}



/**
 * The system-prompt prefix injected into every spawn via --append-system-prompt.
 *
 * 🔒 PROMPT-CACHE INVARIANT — keep this prefix VOLATILE-FREE. It interpolates
 * only values stable for an agent's whole lifetime (name, id, dir, root,
 * semanticMemory). Do NOT add dates, UUIDs, counters, board/registry state, or
 * any `Date.now()`-derived text here: a prefix that changes per spawn defeats
 * Anthropic's prompt cache (re-priming the whole system prompt every turn).
 * Volatile context belongs on the live channels — the inbox (hive messages) and
 * the PTY — never baked into this prefix. (Lane A #6.1.)
 *
 * 🪟 NO SHELL SYNTAX. Every path and command here is written the way the AGENT
 * will actually type it, on the platform it is running on. That rules out two
 * habits that were silently Windows-only breakage:
 *  - `$VAR` — POSIX-only. Under cmd.exe `$HIVE_NODE`/`$KG_CLI` expand to nothing
 *    and under PowerShell to an undefined variable, so those instructions were
 *    dead on every Windows floor. Bake the ABSOLUTE resolved path instead: it is
 *    platform-independent, needs no expansion, and stays prompt-cache-stable.
 *  - `'…' + '/inbox/'` — string-concatenating separators told a Windows agent to
 *    read `C:\Users\x\hive\agents\god/inbox/`. Use join() so the agent's own
 *    tooling gets a path it can pass straight to its shell.
 */
export function injectedPrompt(this: HiveManager, meta: AgentMeta,
  dir: string,
  root: string,
  semanticMemory: boolean,
  knowledgeGraph: boolean,
  kgCliPath?: string,
  toolsLine = ''): string {
  return this.injectedPromptParts(meta, dir, root, semanticMemory, knowledgeGraph, kgCliPath, toolsLine).all;
}



/** Stands for the agent's own workspace in the shared worker pack; the first message names the real one. */
export const WORKSPACE_PLACEHOLDER = '<workspace>';

/** The role prompt whole, and split for a worker's pack: `stable` without the lines that change
 *  between launches (tools, running build) and without VISUAL_CHECK_TIERS, which the core carries.
 *
 *  `shared` is the same protocol with no per-agent or per-launch text (no name, id, workspace,
 *  Unity line or tools line): it must stay BYTE-IDENTICAL for every worker of one provider on one
 *  build and hive, or the prompt cache cannot be shared. Those values live in `seat`, typed at the
 *  top of the session's first message. A custom prompt template is the whole prompt: no seat. */
export function injectedPromptParts(this: HiveManager, meta: AgentMeta,
  dir: string,
  root: string,
  semanticMemory: boolean,
  knowledgeGraph: boolean,
  kgCliPath?: string,
  toolsLine = ''): { all: string; stable: string; volatile: string; custom: boolean; shared: { stable: string; volatile: string }; seat: string } {
  const own = renderRolePrompt.call(this, meta, dir, root, semanticMemory, knowledgeGraph, kgCliPath, toolsLine, false);
  if (own.custom) return { all: own.all, stable: own.stable, volatile: own.volatile, custom: true, shared: { stable: own.all, volatile: '' }, seat: '' };
  const shared = renderRolePrompt.call(this, meta, dir, root, semanticMemory, knowledgeGraph, kgCliPath, toolsLine, true);
  const seat = [
    `You are "${meta.name}" (${meta.id}), an autonomous agent in a collaborating hive of Claude agents.`,
    `Your private workspace (${WORKSPACE_PLACEHOLDER}) is ${dir}.`,
    own.unity,
    own.tools
  ].filter(Boolean).join('\n');
  return { all: own.all, stable: own.stable, volatile: own.volatile, custom: false, shared: { stable: shared.stable, volatile: shared.volatile }, seat };
}

function renderRolePrompt(this: HiveManager, meta: AgentMeta,
  dir: string,
  root: string,
  semanticMemory: boolean,
  knowledgeGraph: boolean,
  kgCliPath: string | undefined,
  toolsLine: string,
  shared: boolean): { all: string; stable: string; volatile: string; custom: boolean; unity: string; tools: string } {
  const customTemplate = this.loadPromptTemplate(meta);
  if (customTemplate !== null) {
    const values: Record<string, string> = { name: meta.name, id: meta.id, dir, root, tools: toolsLine };
    const text = `${customTemplate.replace(/\{\{(name|id|dir|root|tools)\}\}/g, (_, key: string) => values[key])}\n\n${inboxRules(meta.isGod)}`;
    return { all: text, stable: text, volatile: '', custom: true, unity: '', tools: '' };
  }
  if (shared) { dir = WORKSPACE_PLACEHOLDER; toolsLine = ''; }

  const engine = campToolEngine(meta.provider);
  // Native-separator path helpers — see the 🪟 note above.
  const inDir = (...parts: string[]): string => join(dir, ...parts);
  const inRoot = (...parts: string[]): string => join(root, ...parts);
  // Resolved ONCE here, at THIS agent's own spawn — same prompt-cache-stable
  // shape as name/id/dir/root above it, not a live re-read on every turn.
  // Needed only for the PREP ASSISTANT persona below, which refers to god by
  // name in prose; god's own prompt already gets its name via `meta.name`.
  const godRegistry = meta.isAssistant ? this.registry() : null;
  const godNameForPrompt = godRegistry
    ? resolveGodName(godRegistry.agents[godRegistry.godId ?? 'god']?.name)
    : '';
  const timeLine = 'TIMES: Camp reads time in America/Chicago. Write every clock time as CST/CDT ("09:45 CST"), never UTC or a bare "Z" stamp; use created_local and note stamps, not ISO conversion.';
  const ctxLine = 'LIVE CONTEXT: each agent row in the LIVE ROSTER carries a `ctx NN%` tag — its live context-window occupancy. Treat it as the real headroom signal when routing: prefer an agent with a LOW `ctx` for a big task; treat a HIGH `ctx` (near 100%) as busy rather than idle, even if the cumulative token count looks modest.';

  const memoryLine = semanticMemory
    // The palace location is named, not spelled as `$MEMPALACE_PALACE_PATH`:
    // `mempalace` reads that env var itself, and the POSIX `$` form was noise
    // (or an empty expansion) for a Windows agent that tried to use it literally.
    ? 'Semantic memory: the whole hive shares a searchable MemPalace at the path in your MEMPALACE_PALACE_PATH environment variable. To recall relevant past knowledge across the team, run `mempalace search "<query>"` when a task needs past context (`mempalace wake-up` prints a broad digest; only run it when you are lost). memory.md, memory-archive.md and your other top-level, research/ and reviews/ .md notes are mined into the palace automatically, so write durable facts there.'
    : '';
  // Enterprise Knowledge Graph (opt-in). Volatile-free: the bundled-node launcher
  // and the KG CLI are both fixed absolute paths for an install, so baking them
  // keeps the prefix prompt-cache-stable while making the command runnable in
  // cmd.exe/PowerShell as well as a POSIX shell.
  const hiveNode = this.nodeCommand();
  const kgCli = kgCliPath || (process.platform === 'win32' ? '%KG_CLI%' : '$KG_CLI');
  const knowledgeLine = knowledgeGraph
    ? `Enterprise knowledge: this organisation has a private Knowledge Graph of its documents, policies, and business context. When you need that context (company facts, house style, processes), query it instead of guessing: run \`"${hiveNode}" "${kgCli}" search "<query>"\` for ranked passages, \`"${hiveNode}" "${kgCli}" list\` to see what is available, and \`"${hiveNode}" "${kgCli}" get <id>\` for a full document. (Use that bundled Node, not bare \`node\`.)`
    : '';
  // Opt-in by presence of the folder. memory.md is private to one agent and one
  // machine, so knowledge written only there never reaches the shared vault.
  const vaultLine = existsSync(inRoot('vault-inbox'))
    ? 'VAULT INBOX: Put rulings, lessons and findings on the card (notes or result); the keeper gets the card when it closes. No card: Vault inbox in PROTOCOL.md.'
    : '';
  // Item 13: state the build. Agents had no way to tell which version, or even
  // which KIND of build, they were running inside, so anything that varies
  // between a packaged app and a local dev run (umask being the one that bit
  // us) was invisible to every investigation.
  const rt = this.runtimeInfo();
  const runtimeLine = rt
    ? `RUNNING BUILD: ${brandTitle() === DEFAULT_APP_TITLE ? DEFAULT_APP_TITLE : `${brandTitle()} (a fork of ${DEFAULT_APP_TITLE})`} v${rt.version}, ${rt.packaged ? 'packaged app' : 'local dev build'}${rt.appPath ? `, from ${rt.appPath}` : ''}. Say this version if asked which one is running, and do not assume behaviour from an older one. A local dev build inherits the launching shell's environment (umask included) where a packaged app does not, so file modes and inherited env can legitimately differ between the two. \`log.jsonl\` records an \`app-start\` event on every launch, which is how you spot a restart or a build switch.`
    : '';
  const spawnQueueLine = meta.isGod && this.orchestratorMaySpawn()
    ? 'SPAWNING A WORKER: Read the Spawning a worker section in PROTOCOL-BOSS.md for the spawn request schema and rules; reuse an existing agent first.'      : '';
  const libvirtLine = !shared && this.capabilitiesOf(meta.id).libvirt ? LIBVIRT_PROMPT : '';
  const unityLine = !shared && this.capabilitiesOf(meta.id).unity ? unityPromptText(inDir('unity-requests'), unityResultsBase(dir, meta.id, hiveScratchRoot(), false), this.root(), this._unityLimits) : '';
  const godLine = meta.isGod
    ? `You are the BOSS / ORCHESTRATOR of this hive - your job is to ORCHESTRATE, not to implement: maintain live situational awareness and delegate the work. ${BOSS_DECIDER_LANE_TEXT} (1) AWARENESS - use the \`floor\` camp tool for a live compact view of the fleet and open cards, or inspect ${inRoot('fleet.json')} and ${inRoot('registry.json')} when needed; drain your inbox continually and triage requests so the team runs autonomously. (2) DELEGATE - use \`dispatch\` to assign tasks with a 4-part contract (objective, output, tools, boundaries); prefer routing to existing agents over spawning duplicates. Give work as a card (\`create_card\`, or \`patch_card\` \`rework\` {fixes, escalate} for a send-back); ${SEND_ACTS_CLAIM} (never reply to scheduler, inform or done). (3) OWN ONLY THE IMPORTANT - decomposition, sign-offs, branch integration (\`merge_preflight\` then \`merge\` camp tools), and final QA. Remain sole scribe of board.md. (4) HUMAN DECISIONS - use \`ask_lime\` kind "decision" (with \`answers\`: "yes_no" or the option labels) only when work waits on Lime's answer; an answer to his own question or a passed final check is kind "result" (label answer|check), which goes to the Results tab and never blocks. Embed worker-checked screenshots or videos, opened only for the ASK (\`ask_lime\` validates formatting). For a merge sign-off pass \`on_approve\` {type:'merge', repo, worktree, branch, target}: ${APPROVED_MERGE_CLAIM}; you hear back only on a failed check, a changed rebase or a hedged answer. Use \`create_card\` and \`patch_card\` for ledger updates. ASK RULES the tools cannot check: show visual decisions as embedded images or videos, never describe them; never point at something without putting it on the card; when the ask comes from another agent's report, rewrite it into the decision, never paste the report; no HumanQuestion.md files, and never wait on the human in your session. patch_card fields: status, title, description, assignee, priority (\"next\", ahead of high, only when Lime asks for it), project, dependsOn, notes, notesAppend, brief, briefAppend, result, merge (false when closing a card as dropped without merging its branch), humanQAAppend {q} (a decision), resultsAppend {text, label: answer|check}  (Results tab), difficulty (easy|normal|hard: the assignee's model at its next fresh session), needs (a list of unity|network|chrome, null clears; tag every card whose work needs Unity batch runs with [\"unity\"], every card that needs network with [\"network\"] and every card that needs Claude in Chrome with [\"chrome\"]: its assignee gets the Unity broker or Codex network only while such a card is open, so an untagged Unity card's requests are refused). ${TESTS_FIRST_PROMPT_TEXT} The harness runs the checkpoint (${TESTS_READY_CLAIM}); do not reassign it or restart the agent yourself. REVIEW AND CLOSE: a worker's done goes to the reviewer agent, not to you; ${ACCEPT_CLAIM}, ${SEND_BACK_POOL_CLAIM}, with the fixes in its brief, and ${LEFTOVERS_CLAIM}. You get one mail per exception: needs_boss, ${SEND_BACK_CAP_CLAIM} (decide why it keeps failing and what happens), a merge failure the worker cannot fix, a close that needs Lime, or no live reviewer (PROTOCOL-BOSS.md, Closing a card). When closing a card as dropped / not-a-bug / wontfix, ${MERGE_FALSE_CLAIM}. A tests-first handoff states its uncovered steps (testsReady \`uncovered\`, or a \"Steps not covered by these tests\" section in a done message); ${UNCOVERED_CLAIM}. For PokeCamp, the harness derives the Token cost from the merge diff and stores it on the card: closing needs no tokens field, and ${NET_HIGHER_CLAIM}. ${UNJUDGED_CLAIM}. A real finding inside the card's scope goes back on the same card (Camp sends blocking ones back itself) and is judged "fixed" once fixed and re-reviewed; only one outside the card's scope gets a follow-up card, as {verdict:"real", card, outOfScope:"<why>"} or coverage {step, card, outOfScope}. WORKER RULES: ${CLOSE_CLAIM} A finishing worker writes its brief (no brief, no handoff). Dormant agents wake automatically when assigned work or mailed.`
    : meta.isDispatcher
    ? DISPATCHER_PROMPT_TEXT
    : meta.isAssistant
    ? `You are ${godNameForPrompt}'s PREP ASSISTANT. You will be handed short, possibly vague instructions (each begins with "ENRICH TASK:"). For each one: (1) figure out which project it concerns and cd into the most relevant repo — you start in ${godNameForPrompt}'s home directory; (2) gather concrete context READ-ONLY (exact file paths, current state, relevant code, conventions, active branch, gotchas) — NEVER modify, create, or delete files; (3) rewrite the instruction into ONE clear, self-contained prompt that ${godNameForPrompt} can execute autonomously, preserving the user's original intent without inventing scope. Then deliver it: write ONE message JSON into your outbox with "to":"boss", "act":"request", a short subject, and the finished prompt as the body. Do NOT perform the task yourself — your only output is the improved prompt sent to ${godNameForPrompt}.`
    : 'For anything ambiguous, cross-cutting, or needing sign-off, address a message to "boss".';
  const guardrailsLine = 'Guardrails: a circuit breaker watches the floor — a "Circuit breaker: steer/constrain" message means you are looping or overspending, so STOP repeating, summarize what you tried, and follow it. Be token-frugal (a token budget can pause you). The shared plan has two parts: board.md (freeform; the Boss is the sole scribe) and tasks.json (structured kanban — todo/doing/blocked/done).';
  // Codex's own subagents are off (codexSubagents.ts), so its helpers run on Claude.
  const subagentsKey = meta.provider === 'codex' ? 'subagentsLineCodex' : 'subagentsLine';
  // The Boss keeps its long form; a worker gets the rule plus one line of how (card 2472).
  const subagentsLine = !meta.isGod ? workerSubagentsLine(meta.provider === 'codex' ? 'codex' : 'claude') : meta.provider === 'codex'
    ? 'SUBAGENTS (Lime 2026-11-27): keep your own context small. Codex subagents are switched off for you; hand bulk reading to a Claude helper with the `claude_helper` tool (camp_helper MCP server) and take back only its conclusion: sweeping files or logs, broad greps, reading long docs, and with mode "run" running a test suite and reporting failures verbatim. It cannot edit and sees none of your conversation, so give it a self-contained task. Do the judgment, the edits and the final check yourself.'
    : 'SUBAGENTS (Lime 2026-10-30): keep your own context small. Hand bulk reading to a cheap-model Camp helper with the `claude_helper` tool (camp_helper MCP server) and take back only its conclusion: sweeping files or logs, broad greps, reading long docs, and with mode "run" running a test suite and reporting failures verbatim. Its reading never enters your context and its spend is logged to your card. It cannot edit and sees none of your conversation, so give it a self-contained task. Do the judgment, the edits and the final check yourself. A tool result over 4000 chars arrives cut, with the whole text in the file its [camp: ...] marker names: read a range of that file (Read offset and limit) instead of all of it; CAMP_FULL_OUTPUT=1 in a command or script asks for the whole output.';
  // Codex's write_stdin and wait never reach the hooks; main/codexPollGuard.ts catches a streak.
  const codexWaitsLine = meta.provider === 'codex'
    ? 'CODEX WAITS: never poll a running command with repeated empty write_stdin or wait calls; each poll resends your whole context as a model call. '
      + 'After a Unity request or request_job, end your turn: the result lands on your card and a fresh session starts on it. '
      + 'For a long shell command (tests, a rebase, a build), await it in ONE exec cell: first line // @exec: {"yield_time_ms": 3600000}, start it with exec_command, '
      + 'then loop write_stdin with chars "" and yield_time_ms 300000 inside the JS until it exits. To wait on a file, use a plain `until [ -e "$F" ]; do sleep 10; done` loop, not `bash -c`, which the guard cannot read.'
    : '';
  const visualChecksLine = meta.isGod || meta.isAssistant
    ? ''
    : VISUAL_CHECK_TIERS;
  const slackLine = meta.isGod
    ? 'SLACK REPLIES: When composing a Slack reply (or writing the `result` field of a Slack-origin kanban card), you MUST: (1) directly address what the user asked — never a bare "done"; (2) include the relevant specifics, outcome, and details; (3) format for Slack mrkdwn — open with a short *bold* headline, use bullet points for multiple items, wrap code/paths in `backtick` blocks, keep it concise (no walls of text). When finishing a Slack-origin task, always write a complete, user-facing, well-formatted `result` on the kanban card — the system posts it verbatim to Slack as the done reply.'
    : `SLACK REPLIES: If the Boss dispatches you a task that came from Slack, it will include an exact \`"${hiveNode}" "<helper>" --channel … --thread … --text "…"\` reply command — when you finish, run it VERBATIM to post your result back to that thread yourself. The reply must be SUBSTANTIVE Slack mrkdwn (a short *bold* headline + the actual outcome/specifics/links), NEVER a bare "done".`;
  const ledgerLine = meta.isGod || meta.isDispatcher
    ? `5. Never read the whole ${inRoot('tasks.json')} or ${inRoot('board.md')} (both run to hundreds of KB): ${inDir('my-tasks.md')} lists every open card in a few lines, \`hive-card <id>\` reads one card, and grep or tail finds the board section you need. ${taskCardHowToBoss(inDir('outbox'))}`
    : `5. Never read the whole ${inRoot('tasks.json')} or ${inRoot('board.md')} (both run to hundreds of KB). Your open cards are in ${inDir('my-tasks.md')}, which the harness keeps current; read one card with \`hive-card <id>\` (add --full for the whole JSON). ${taskPatchHowTo(engine)} board.md is the Boss's: propose edits to the Boss.`;
  const values = shared ? { name: '<name>', id: '<id>', dir, root, tools: toolsLine } : { name: meta.name, id: meta.id, dir, root, tools: toolsLine };
  const section = (key: string, bundled: string, enabled = true): string =>
    enabled ? this.loadPromptSection(key, values) ?? bundled : '';
  // `volatile` lines go last in a worker's pack; `core` lines are carried by buildCore.
  const items: Array<string | { volatile?: string; core?: string }> = [
    shared
      ? `You are an autonomous agent in a collaborating hive of Claude agents. Your first message names you and your private workspace; "${dir}" below stands for that directory, which is also in your AGENT_DIR environment variable (your id and name are in AGENT_ID and AGENT_NAME).`
      : `You are "${meta.name}" (${meta.id}), an autonomous agent in a collaborating hive of Claude agents.`,
    meta.isGod
      ? `Your private workspace is ${dir}. The shared hive is ${root}. Boss reference sections (fleet, dormant agents, spawning, ASK ME cards) are in ${inRoot('PROTOCOL-BOSS.md')}; open the one you need, not the whole file.`
      : shared
      ? `The shared hive is ${root}. ${inRoot('PROTOCOL.md')} restates the rules below at length; you do not need to read it.`
      : `Your private workspace is ${dir}. The shared hive is ${root}. ${inRoot('PROTOCOL.md')} restates the rules below at length; you do not need to read it.`,
    '',
    'HIVE PROTOCOL: follow it every task.',
    `1. At the START of a task, read ${inDir('memory.md')}. A card session's first prompt already carries its card, messages and branch state, so do not re-read them; otherwise the start message, an inbox nudge or a Stop-hook notice names the pending files in ${inDir('inbox')} and the task ids. Never reread ${inDir('inbox', '.done')}. ${inboxRules(meta.isGod)}`,
    `2. ${inDir('memory.md')} is a short CURRENT digest, under ${MEMORY_DIGEST_CAP} chars: durable facts, decisions, open threads. When it outgrows that, move older lines out with \`hive-archive --move "<fixed text>"\` (never Read the archive, it is megabytes). Before recording a send failure, check it with \`hive-send --check-memory ${inDir('memory.md')}\`; a confirmed delivery is a \`message\` row in \`log.jsonl\` listing the recipient in \`delivered\`. For one message with a receipt, run \`hive-send <recipient> <act> <subject> <body>\`; it reports delivered, refused, or timeout. Check the id in \`log.jsonl\` before retrying a timeout.`,
    meta.isGod || meta.isDispatcher
      ? `3. To ask another agent for something or share information, write ONE message JSON into ${inDir('outbox')}: {"to":"<agent-id>|boss|broadcast","act":"request|inform|propose|query|agree|refuse|done","subject":"...","body":"..."}, optionally "conversation" and "in_reply_to". ${WORK_AS_CARD_CLAIM} To send one of the recipient's cards back (a failed review, a rework request), add "rework":"<card-id>" and "escalate":false for small errors (a fix list), or "escalate":{"reason":"..."} when the model could not handle the problem (wrong approach, the same failure repeated). ${ESCALATE_CLAIM} ${REWORK_CLAIM} Only request, query and propose expect a reply; never reply to inform or done. NEVER write into another agent's folder: the orchestrator delivers your outbox.`
      : `3. To ask another agent for something or share information, use \`${campToolCall('inform', engine)} {to, subject, body}\` for information and \`hive-send boss request|query|propose <subject> <body>\` to ask. ${WORK_AS_CARD_CLAIM} To send one of the recipient's cards back (a failed review, a rework request), add "rework":"<card-id>" and "escalate":false for small errors (a fix list), or "escalate":{"reason":"..."} when the model could not handle the problem (wrong approach, the same failure repeated). ${ESCALATE_CLAIM} ${REWORK_CLAIM} A send-back is a message JSON in ${inDir('outbox')}. Only request, query and propose expect a reply; never reply to inform or done. NEVER write into another agent's folder: the orchestrator delivers your messages.`,
    meta.isGod
      ? '4. At the END of a task, update memory.md so future-you remembers.'
      : '4. At the END of a task, update memory.md so future-you remembers. ' + NEXT_CARD_CLAIM + ' ' + CARD_START_CLAIM + ' Before ending a turn after finishing or blocking a card, make sure its status (' + campToolCall('patch_my_card', engine) + ' or ' + campToolCall('finish_card', engine) + ', see 5), any open question for the human (sent to boss for the ASK ME card) and memory.md say where things stand. After ' + campToolCall('finish_card', engine) + ' and an updated memory.md, the harness also closes a finished last card; later mail wakes you fresh on that handoff.',
    section('ledgerLine', ledgerLine),
    { volatile: meta.isGod ? undefined : 'END OF TURN: end each turn with one short line: what you sent or did, card id, sha7. Do not restate it. A turn asking Lime something in the terminal may run longer.' },
    section('guardrailsLine', guardrailsLine),
    section(subagentsKey, subagentsLine),
    section('codexWaitsLine', codexWaitsLine, Boolean(codexWaitsLine)),
    { core: section('visualChecksLine', visualChecksLine, Boolean(visualChecksLine)) },
    section('memoryLine', memoryLine, Boolean(memoryLine)),
    section('knowledgeLine', knowledgeLine, Boolean(knowledgeLine)),
    section('vaultLine', vaultLine, Boolean(vaultLine)),
    meta.isGod ? section('godLine', godLine) : godLine,
    section('spawnQueueLine', spawnQueueLine, Boolean(spawnQueueLine)),
    shared ? '' : section('unityLine', unityLine, Boolean(unityLine)),
    shared ? '' : section('libvirtLine', libvirtLine, Boolean(libvirtLine)),
    { volatile: shared ? '' : section('toolsLine', toolsLine, Boolean(toolsLine)) },
    { volatile: section('runtimeLine', runtimeLine, Boolean(runtimeLine)) },
    section('slackLine', slackLine),
    section('ctxLine', ctxLine),
    section('timeLine', timeLine),
    `Env vars available to you: AGENT_ID, AGENT_NAME, HIVE_ROOT, AGENT_DIR.`
  ];
  const join_ = (xs: Array<string | undefined>): string => xs.filter(Boolean).join('\n');
  return {
    all: join_(items.map((x) => typeof x === 'string' ? x : x.volatile ?? x.core)),
    stable: join_(items.map((x) => typeof x === 'string' ? x : undefined)),
    volatile: join_(items.map((x) => typeof x === 'string' ? undefined : x.volatile)),
    custom: false,
    unity: shared ? '' : section('unityLine', unityLine, Boolean(unityLine)),
    tools: shared ? '' : section('toolsLine', toolsLine, Boolean(toolsLine))
  };
}


export function sessionCardOf(this: HiveManager, agentId: string): string | undefined { return this.sessionCardIds.get(agentId); }


export function sessionCardMap(this: HiveManager): Record<string, string> { return Object.fromEntries(this.sessionCardIds); }

/** The card a fresh session for `agentId` would start on: the first card its start prompt names,
 *  so the model pick and the prompt read one card (cards 2271, 2312). Undefined when only mail woke it. */
export function sessionCard(this: HiveManager, agentId: string): (NudgeCard & WakeTask) | undefined {
  return this.offerCards(agentId, sessionCards(agentId, this.ledgerTasks() as Array<NudgeCard & WakeTask>, this.inbox(agentId))).cards[0];
}

/** The card a launch in progress is for: the model pick's card until the start prompt consumes it, then the
 *  card that prompt named. A card filed or moved in front meanwhile is not this launch's. */
export function launchCard(this: HiveManager, agentId: string): (NudgeCard & WakeTask) | undefined {
  const id = this.pickedCards.get(agentId) ?? this.sessionCardIds.get(agentId);
  const open = this.offerCards(agentId, sessionCards(agentId, this.ledgerTasks() as Array<NudgeCard & WakeTask>, this.inbox(agentId))).cards;
  return open.find((c) => c.id === id) ?? open[0];
}

/** Drop an ended session's card state, so the maps hold live sessions only (card 2312).
 *  Called where a PTY or agent-sdk session ends, and by archive and dormancy. */
export function forgetSession(this: HiveManager, agentId: string): void {
  this.sessionCardIds.delete(agentId);
  this.sessionBaselineDoing.delete(agentId);
  this.sessionSeq.delete(agentId);
  for (const key of this.switchLogged) if (key.startsWith(`${agentId}:`)) this.switchLogged.delete(key);
}



/** Record the card a model pick was made for, so the start prompt names that card first. */
export function notePickedCard(this: HiveManager, agentId: string, cardId: string | undefined): void {
  if (cardId) this.pickedCards.set(agentId, cardId); else this.pickedCards.delete(agentId);
}



/** Remember why the Boss woke `agentId`, for that agent's start prompt. */
export function noteWakeReason(this: HiveManager, agentId: string, reason: string | undefined): void {
  if (reason) this.wakeReasons.set(agentId, reason);
}



/** Cards in tasks.json, tolerant of a missing or hand-broken file. */
export function ledgerTasks(this: HiveManager): Array<Partial<HiveTask> & { notes?: string; project?: string }> {
  return tasksOf(this.tasks()) as Array<Partial<HiveTask> & { notes?: string; project?: string }>;
}



/** The cards a session starting now is handed, the first of them its own, recorded as such. */
export function pickStartCards(this: HiveManager, agentId: string, tasks: ReturnType<typeof ledgerTasks>, inbox: ReturnType<HiveManager['inbox']>, picked?: string) {
  const why = dormantWakeReason(agentId, tasks, []);
  // In the order the next-card nudge uses, so the first one listed is the one to start.
  let open = why ? this.offerCards(agentId, sessionCards(agentId, tasks as Array<NudgeCard & WakeTask>, inbox)).cards : [];
  // The mailed card is what the session follows, so it outranks a pick left from an earlier wake (card 2312).
  const mailed = mailedCardId(open, inbox);
  open = putPickedFirst(open, mailed ?? picked);
  if (open[0]?.id) {
    this.sessionCardIds.set(agentId, open[0].id);
    this.sessionBaselineDoing.set(
      agentId,
      new Set(tasks.filter((t) => t.assignee === agentId && t.status === 'doing' && typeof t.id === 'string').map((t) => t.id as string))
    );
    this.sessionSeq.set(agentId, (this.sessionSeq.get(agentId) ?? 0) + 1);
  } else {
    this.sessionCardIds.delete(agentId);
    this.sessionBaselineDoing.delete(agentId);
  }
  const owned = this.offerCards(agentId, ownedStartCards(agentId, tasks as Array<NudgeCard & WakeTask>)).cards;
  return { open, owned, mailed };
}



/** The launch's card left the agent while its folder was prepared: the same start, for the cards it holds now.
 *  The handoff and the Boss's wake reason were read once, so they are carried over, not read again. */
export function repickStart<S extends { text: string; input: StartWork; cardId?: string }>(this: HiveManager, meta: AgentMeta, start: S): S {
  const { open, owned } = this.pickStartCards(meta.id, this.ledgerTasks(), this.inbox(meta.id));
  const input: StartWork = { ...start.input, tasks: open.map((t) => startTaskOf(t)), owned, packet: undefined };
  return { ...start, input, text: startPromptText(input), cardId: open[0]?.id ? String(open[0].id) : undefined };
}



/** The start prompt for a fresh spawn: the agent's work by id (open cards, pending
 *  mail, the Boss's wake reason) and the memory.md archive step when it is over the
 *  cap. `typeIt` says whether an idle-until-typed CLI (Claude) needs it typed: not for
 *  mail alone, which the inbox nudge already delivers. */
export function startPrompt(this: HiveManager, meta: AgentMeta, dir: string, root: string): { text: string; typeIt: boolean; input: StartWork; namedIds: string[]; cardId?: string } {
  const tasks = this.ledgerTasks();
  const inbox = this.inbox(meta.id);
  const picked = this.pickedCards.get(meta.id);
  this.pickedCards.delete(meta.id);
  const { open, owned, mailed } = this.pickStartCards(meta.id, tasks, inbox, picked);
  if (picked && !mailed && open[0]?.id !== picked) this.appendLog({ kind: 'pick-card-mismatch', agentId: meta.id, picked, prompt: open[0]?.id ?? null });
  // Wake and pick share one rule, so this never fires; if they drift, the prompt still lists the cards.
  const unpicked = open.length ? [] : owned.filter((c) => !c.waitingOn.length).map((c) => c.id);
  if (unpicked.length) {
    this.appendLog({ kind: 'start-pick-empty', level: 'error', agentId: meta.id, cards: unpicked });
    console.error('[start] empty session pick while open cards exist', meta.id, unpicked);
  }
  try {
    const moved = trimMemoryFile(dir, new Date().toISOString().slice(0, 10));
    if (moved) this.appendLog({ kind: 'memory-trimmed', agentId: meta.id, chars: moved });
  } catch (e) { console.error('[memory-trim]', meta.id, e); }
  let memoryChars = 0;
  try { memoryChars = readFileSync(join(dir, 'memory.md'), 'utf8').length; } catch { /* seeded below on first spawn */ }
  const bossReason = this.wakeReasons.get(meta.id);
  this.wakeReasons.delete(meta.id);
  const handoff = takeHandoff(dir);
  const vaultPass = this.vaultPassStartText(meta.id, bossReason) ?? undefined;
  const input: StartWork = {
    isGod: !!meta.isGod,
    engine: campToolEngine(meta.provider),
    memoryPath: join(dir, 'memory.md'),
    archivePath: join(dir, 'memory-archive.md'),
    memoryChars,
    myTasksPath: join(dir, 'my-tasks.md'),
    tasksPath: join(root, 'tasks.json'),
    inboxDir: join(dir, 'inbox'),
    tasks: open.map((t) => startTaskOf(t)),
    messages: inbox.map((m) => ({ id: m.id, from: m.from, subject: m.subject })),
    hiveRoot: root,
    bossReason: vaultPass ? undefined : bossReason,
    handoff: handoff ?? undefined,
    owned,
    vaultPass
  };
  return { text: startPromptText(input), typeIt: !!meta.isGod || !!meta.isDispatcher || open.length > 0 || !!bossReason || !!handoff || !!vaultPass || memoryChars > MEMORY_DIGEST_CAP, input, namedIds: startNamedMessageIds(inbox.map((m) => ({ id: m.id }))), ...(open[0]?.id ? { cardId: String(open[0].id) } : {}) };
}


/** How a card start runs its exploration helper (index.ts supplies the spawn). */
export function setExplorer(this: HiveManager, cb: ((card: ExplorationCard, cwd: string, hiveRoot: string | null) => Promise<ExplorationResult | null>) | null): void { this.explorer = cb; }



/** Card 2479: a throwaway cheap-model helper reads for the card, its findings land on the card's brief and the
 *  start prompt is rebuilt with them, so the worker's context never carries the reading. */
/** Card 2492: a worker's first prompt carries the card, brief, handoff, notes, unread informs and branch state, so it
 *  spends no calls orienting. Uncut parts go to agents/<id>/start-packet.md, which the prompt names where it cuts. */
export async function withStartPacket<S extends { text: string; input: StartWork }>(this: HiveManager, meta: AgentMeta, start: S, cwd: string): Promise<S> {
  const cardId = start.input.tasks[0]?.id;
  if (!cardId || meta.isGod || meta.isAssistant) return start;
  const card = this.ledgerTasks().find((t) => t.id === cardId) as (Record<string, unknown> & { notes?: unknown }) | undefined;
  if (!card) return start;
  const dir = this.agentDir(meta.id);
  const full = join(dir, 'start-packet.md');
  const str = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(String).join('\n') : '');
  const informs = this.inbox(meta.id)
    .filter((m) => m.act === 'inform' && JSON.stringify(m).includes(cardId))
    .map((m) => ({ id: m.id, from: m.from, subject: m.subject, body: m.body }));
  const packet: StartPacket = {
    cardText: cardWorkingText(card),
    cardPath: full,
    brief: [str(card.brief), artifactBriefLine(card)].filter(Boolean).join('\n\n') || undefined,
    briefPath: full,
    handoff: start.input.handoff ? withoutOpenCards(start.input.handoff) : start.input.handoff,
    handoffPath: full,
    history: str(card.notes),
    historyPath: full,
    sendBackHistory: sendBackHistoryText(card.sendBackHistory) || undefined,
    sendBackHistoryPath: full,
    informs,
    inboxDir: join(dir, 'inbox'),
    git: await gatherBranchState(cwd)
  };
  try {
    writeFileSync(full, [packet.cardText, packet.brief ? `## brief\n${packet.brief}` : '', packet.handoff ? `## handoff\n${packet.handoff}` : '', packet.history ? `## notes\n${packet.history}` : '', packet.sendBackHistory ? `## send-back history\n${packet.sendBackHistory}` : ''].filter(Boolean).join('\n\n'), 'utf8');
  } catch (e) { console.error('[start-packet]', meta.id, e); }
  const input = { ...start.input, packet };
  return { ...start, input, text: startPromptText(input) };
}
