// Generated docs and embedded scripts the Hive writes out (split out of hive.ts by card 4500).
import { COMMAND_GROUPS } from '../shared/claudeCommands';
import { HOOK_FRAME_JS } from './hookFrame';
import { STUDIO_HOOK_LIMITS_DEFAULT } from './studioHookLimits';
import type { ListedCodexHook } from '../shared/codexSandbox';
import { POOL_LAUNCH_ENV } from './poolStartupLifecycle';
import { SPAWN_KIND_PROSE } from './engineChoice';
import { WORK_KINDS, WORK_KIND_GUIDE } from '../shared/workKind';
import { execFile, spawn } from './childProcess';
import { AGENT_PRIORITY, inAgentScope } from './agentScope';
import { resolveCommand } from './shellEnv';
import { ESCALATE_CLAIM, REWORK_CLAIM, SEND_BACK_CAP_CLAIM, type HiveTask } from './hiveTypes';
import { FINISH_CARD_CLAIM } from './finishCardClaim';
import { CLOSE_CLAIM, NET_HIGHER_CLAIM, UNCOVERED_CLAIM, UNJUDGED_CLAIM } from './taskPatchGates';
import { MERGE_FALSE_CLAIM, PARTIAL_HOLD_CLAIM } from './harnessFfMerge';
import { TESTS_READY_CLAIM } from './testsCheckpoint';
import { SEND_ACTS_CLAIM, WORK_AS_CARD_CLAIM } from '../shared/workMail';
import { CARD_START_CLAIM, NEXT_CARD_CLAIM } from './todoNudge';
import { STEP_CLAIM } from './stepBoundary';
import { ACK_CLAIM } from './hiveAck';
import { campToolCall } from '../shared/campToolCall';
import { classifyAskAnswer } from '../shared/askAnswerClass';
import { ACCEPT_CLAIM, LEFTOVER_NOTES_CLAIM, LEFTOVERS_CLAIM } from './hiveReview';
import { SEND_BACK_POOL_CLAIM } from './hiveRework';
import { DISPATCHER_REFUSED_CLAIM } from '../shared/bossLane';
import { DEFAULT_TIMINGS } from './timings';

const MS_PER_MINUTE = 60_000;


/** `<hive>/bin/runtime/hive-blender`: headless Blender for agents. `flatpak run` cannot start
 *  inside the agent jail (main/blenderGuard.ts refuses it there), so this runs the flatpak's own
 *  binary, which does. */
export const HIVE_BLENDER_SH = `#!/bin/sh
app=org.blender.Blender
loc=$(flatpak info --show-location "$app" 2>/dev/null)
for d in "$loc" "$HOME/.local/share/flatpak/app/$app/current/active" "/var/lib/flatpak/app/$app/current/active"; do
  if [ -n "$d" ] && [ -x "$d/files/blender/blender" ]; then exec "$d/files/blender/blender" "$@"; fi
done
echo "hive-blender: the $app flatpak is not installed (flatpak install flathub $app)" >&2
exit 127
`;

/** `text` on one line, cut to `max` characters. */
export function oneLine(text: unknown, max: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ─── PROTOCOL.md (every agent) and PROTOCOL-BOSS.md (the Boss) ─────────────

/** The Claude Code command reference written to <hive>/COMMANDS.md, rendered from
 *  the SAME source as the UI "commands" tab so they never drift. Leads with the
 *  orchestrator note: slash = own session only, cli = shell/fleet; monitor
 *  siblings via fleet.json (claude agents does NOT see them). */
export function renderCommandsMd(): string {
  const lines: string[] = [
    '# Claude Code commands',
    '',
    'Reference of the Claude Code commands available to you. Two kinds:',
    '- **slash** commands act ONLY on your own session — you CANNOT run them on another agent\'s terminal.',
    '- **cli** commands run in your shell (Bash) and can target the fleet, spawn, or query.',
    '',
    'Bug origins (which agent, model and step kind wrote the bugs that cost fix cards, with the fix spend): run `node scripts/bug-origin-report.cjs <hive-root>` in the Camp repo. Read-only.',
    '',
    'To MONITOR the other agents in this hive, read `fleet.json` in the hive root (live per-agent tokens, cost, status, last tool, breaker level, inbox backlog) plus `registry.json` — `claude agents` does NOT list your hive siblings. Use `claude -p "..." --output-format json` for a one-off headless query.',
    ''
  ];
  for (const g of COMMAND_GROUPS) {
    lines.push(`## ${g.title}`, '');
    for (const it of g.items) {
      lines.push(`- \`${it.cmd.trim()}\` _(${it.kind})_ — ${it.desc}${it.usage ? ` e.g. \`${it.usage}\`` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
export const COMMANDS_MD = renderCommandsMd();

export const PROTOCOL_MD = `# Hive protocol

You are one of several Claude agents sharing this hive. Coordination is entirely
file-based; the harness (main process) is the only thing that runs git and the
only thing that moves messages between agents.

## Your workspace — \`agents/<your-id>/\`
- \`identity.md\`: who you are (read-only; the harness writes it).
- \`memory.md\`: a short CURRENT digest (under 8000 chars). Read it at the start of a task; update it as you learn. Trim it with \`hive-archive --move "<fixed text>"\`, never an in-place \`sed -i\` or \`>\` rewrite.
- \`memory-archive.md\`: older or superseded memory, moved out of memory.md by appending with \`hive-archive [file]\` or stdin, or by \`hive-archive --move <text>\` out of memory.md (never deleted). Never Read it whole: it grows to megabytes.
- \`my-tasks.md\`: your open cards from tasks.json (the harness rewrites it; read-only).
- \`inbox/\`: messages addressed to you. Read the ones you are handed (by id) or that are pending.
- \`inbox/.done/\`: handled messages. ${ACK_CLAIM} The action is kept beside the filed message as \`.action.json\`. Your inbox directory is authoritative: work everything still pending in it. A message id a nudge names that is already in inbox/.done/ was handled on an earlier turn, so ignore it. Act autonomously.
- \`outbox/\`: drop messages here to send them. The harness delivers them.

A fresh session remembers nothing of the last one, so before you end a turn after finishing or blocking a card, keep its status (a
\`task-patch\`, below), any question for the human (sent to \`boss\` for the ASK ME card) and
\`memory.md\` current. After a done report, a written card brief and an updated memory.md, the harness also closes a finished last card; later mail wakes you fresh to answer from that handoff.

**Never write into another agent's folder.** Write to your own \`outbox/\`; the
orchestrator routes it. This keeps every file single-writer.

## Vault inbox (when \`vault-inbox/\` exists in the hive root)
\`memory.md\` is private to you and to this machine. Anything another session would need later
(a human ruling or preference, a lesson or gotcha, a project/tool/machine fact, a sourced research
finding) ALSO goes into \`vault-inbox/\` as one new markdown file named
\`<UTC yyyymmddThhmmssZ>-<your-id>-<slug>.md\`, shaped as \`vault-inbox/README.md\`
shows. File it when you learn it; do not check whether the vault already has it. The vault keeper
drains the folder, sorts new from known and writes the vault. Never edit or move another entry. Open to-dos stay on cards.
When a card that merged work closes, the harness hands that card to the vault keeper as its last stage: the whole
card, one card at a time, and the keeper's verdict lands on the card. Put rulings, lessons and research on the card; file here only what no card holds.

## Sending a message
For a single send with a correlated result, run \`hive-send <recipient> <act> <subject> <body>\`. It waits for \`outbox/.receipts/<id>.json\`; outcomes are delivered, refused, or timeout. A timeout is ambiguous: check that id in \`log.jsonl\` before retrying. A \`message\` row with the same id and recipient in \`delivered\` confirms delivery; a \`drop\` row explains a refusal. The router may already have consumed the outbox file, so its absence is not a send result. Before documenting a failed send in memory, run \`hive-send --check-memory <path-to-memory.md>\`; it flags matching delivered log rows and prints the row.

To see where an old name, path or value is still in use, run \`hive-old-value <value>...\`; \`--help\` says what it reads and its exit codes.

Write one JSON file into \`outbox/\` (any filename ending in \`.json\`):

\`\`\`json
{
  "to": "<agent-id> | boss | broadcast",
  "act": "request | inform | propose | query | agree | refuse | done",
  "subject": "one-line summary",
  "body": "the details",
  "conversation": "carry this across a thread (optional)",
  "in_reply_to": "<message id you're replying to> (optional)",
  "rework": "<card-id> (optional)",
  "escalate": "false or {\"reason\": \"...\"} (required with rework, refused without it)"
}
\`\`\`

Add \`"rework"\` when the message sends one of the recipient's cards back for another
round (a failed review, a rework request). ${REWORK_CLAIM} The send-back is recorded on the card
(\`sendBacks\`, \`sendBackHistory\`, notes), which carries the message; it is not mailed.

Every rework also carries \`"escalate"\`, decided each time: \`false\` when the fixes are
small (a fix list the same model can work through), or \`{"reason": "..."}\` when the model
could not handle the problem (the wrong approach, the same failure again, a problem beyond
it). ${ESCALATE_CLAIM} The card notes name
the model it moves to. An \`escalate\` without \`rework\` is refused too, and the refusal is mailed back.

Add \`"noCodeChange": true\` to a rework that asks for no commit (a card field, evidence, an
answer). The next done may then stay at the same head, and it goes to review. Without it, a
done at the sent-back head is refused.

The Boss's messages carry its internal id in \`"from"\`. Address it as \`boss\` and
call it the Boss; never repeat that id in anything you write.

The harness fills in \`id\`, \`from\`, \`hops\`, and timestamps.

## Rules of the road
- ${WORK_AS_CARD_CLAIM} (A spawned worker takes them too.) To another worker
  they are refused and the refusal comes back to you.
- Only \`request\`, \`query\`, and \`propose\` expect a reply. \`inform\` and \`done\` are terminal —
  don't reply to them, or two agents will loop forever.
- For anything ambiguous, cross-cutting, or needing sign-off, message \`boss\` — the
  Boss clarifies answers for you so you rarely need the human directly.
- A change to \`~/.claude\` goes through the claudeChange field of \`${campToolCall('finish_card', 'claude-repl')}\` (Antigravity: \`${campToolCall('finish_card', 'agy')}\`), never a branch or a mail: a card fenced to it
  starts you in a copy and that call sends what you changed; on any other card clone it into your scratch folder.
  After the review Camp shows Lime the diff and applies it on a yes.
- There is NO separate human-approval queue. Human-in-the-loop is native to Claude
  Code: a tool you run that needs permission prompts in your own session (the human
  can approve it remotely from their phone via \`/remote-control\`). If you genuinely
  need a human decision, raise it with \`boss\` (a message \`"to": "human"\` is routed to
  the Boss, the human's proxy on the floor).
- \`board.md\` is the shared plan. Don't edit it directly — \`propose\` changes to \`boss\`,
  who is its sole scribe.
- Re-reading a message you already moved to \`.done/\` is a no-op. Don't reprocess.
- After \`git worktree add\` of a Unity repo, run \`hive/bin/worktree-art.sh sync <main> <worktree>\`:
  the art is gitignored, and a worktree without it records broken video.
- Headless Blender: run \`hive-blender -b ...\` (on your PATH). It runs the Blender flatpak's own
  binary; the flatpak launcher cannot start inside the agent jail, and the guard refuses it there.
- Still of a web page (a Camp page URL or an HTML file): \`hive-shot <url|file> <out.png> [--width 390]
  [--height 844] [--scale 1] [--wait-ms 1000]\` (on your PATH) runs headless Chrome the jail allows
  and prints {ok,path,bytes,width,height}. Do not launch a browser or Electron for a still yourself.

## The work: board.md vs tasks.json
There are two shared surfaces, both in the hive root:
- \`board.md\` — the freeform narrative plan. The Boss is its sole scribe; others \`propose\` edits.
- \`tasks.json\` — the structured task ledger (stored status \`todo / doing / done\`; \`blocked\` is derived from what the card waits on, with title,
  assignee, priority, deps). Keep the task you're working reflected in its status.

Both files run to hundreds of KB, so never read either one whole. Your open cards are in
\`agents/<your-id>/my-tasks.md\`; read one card with \`hive-card <id>\` (on your PATH; it prints the card's working fields
with long notes and briefs cut to their newest part, and \`hive-card <id> --full\` prints the whole JSON).

## Changing a card
\`tasks.json\` is read-only for agents: the harness is its only writer, so two agents can never
overwrite each other's edit. To change one of YOUR cards, write one JSON file into \`outbox/\`:

\`\`\`json
{
  "to": "harness",
  "act": "task-patch",
  "body": { "id": "<card-id>", "status": "doing", "notesAppend": "<one-line progress>" }
}
\`\`\`

Send only the fields you change: \`status\` (\`todo\` or \`doing\`), \`notesAppend\`
(one line added to the card's notes), \`brief\` (replaces), \`briefAppend\` (appends) and \`result\` (the outcome summary). The harness applies it
within a couple of seconds and mails you back only when it refuses (not your card, a field you may
not set, a bad status). Anything else about a card, ask \`boss\`.

${CLOSE_CLAIM} When your work is finished, call \`${campToolCall('finish_card', 'claude-repl')}\` (Antigravity: \`${campToolCall('finish_card', 'agy')}\`) once: ${FINISH_CARD_CLAIM}.
The \`brief\` says what was done, files/branches/commits, gotchas, decisions, how to verify, what is left. If the scope is incomplete or needs a
Boss ruling, ${PARTIAL_HOLD_CLAIM}. The done message parks the card waiting on review
(never leave it \`doing\`: a doing card is handed back to you every turn; parking it without a written \`brief\` is refused). A worker's \`"status": "done"\` is refused. The \`brief\` is never cleared on status changes, and closing a card keeps the brief.

${NEXT_CARD_CLAIM} ${CARD_START_CLAIM} The fresh session's start message provides
the card description, its handoff brief and the memory.md pointer. Rework on a card this session already
worked stays here. Opted-in resident workers (\`residentAgents\`, standing policy for Turtwig) are the
exception: they stay warm on one PTY across idle and card boundaries, compact in place at safe turn
boundaries when context pressure calls for it, and still keep normal operator stop, crash recovery,
checkpoints, and merge review gates.

## Chrome
Claude in Chrome is not available in a Code Mode session. If your work needs to drive Chrome, ask the Boss to tag your card needs [\"chrome\"]: while that card is open you start with Code Mode off and --chrome. Without the tag you have no Chrome tools.

## Unity runs
The UNITY line in your prompt states the run limits. A request over them waits in your queue and you
are told once. So batch every test for a change into one run, and never send a repeat run to re-check
a passing result: the result.json you already have is the answer.

## SplatSprites exports
Export strips on the graphics card: \`request_job\` with kind "splat" and spec {script: "tools/<monster>.py", clips: [every clip to export], project?}, never kind "bake"; the same request again continues a stopped one.

## Asking the human
If you genuinely need a human decision or an action only the human can take, message \`boss\` with
the decision in one or two sentences. The Boss writes the ASK ME card and routes the answer back. Otherwise act autonomously.

## Guardrails: circuit breaker & token budgets
A circuit breaker watches every agent for runaway behavior (looping on the same tool, error storms,
overspending). It escalates gently: \`steer\` → \`constrain\` → \`stop\`. If a \`Circuit breaker: steer\`
or \`Circuit breaker: constrain\` message lands in your inbox, you ARE the problem it caught: stop
repeating, summarize what you've tried, and do exactly what the message says (constrain = go read-only
and get the Boss's sign-off before more tool calls). Be **token-frugal**: the floor has a token budget and
each agent can have its own token limit; crossing it trips the breaker. Prefer references over pasted
content, and \`/compact\` your own session when context gets heavy.

## Semantic memory (optional, when \`mempalace\` is installed)
When \`MEMPALACE_PALACE_PATH\` is set in your environment, the hive shares a
searchable MemPalace and you have the \`mempalace\` CLI:
- \`mempalace search "<query>"\`: recall relevant past knowledge across the whole
  team by meaning (not just keywords). Add \`--wing <agent-id>\` to scope to one
  agent, \`--results N\` to widen.
- \`mempalace wake-up\`: a broad digest of what matters, for when you are lost.

Your \`memory.md\` and \`memory-archive.md\` are mined into the palace automatically, so the
durable facts you write there become searchable by every agent. You don't run \`mine\` yourself.
`;

/** Boss-only sections, kept out of PROTOCOL.md so workers do not pay for them. */
export function protocolBossMarkdown(): string {
  const PROTOCOL_BOSS_MD = `# Hive protocol: Boss sections

Read a section here when you need it. The worker rules every agent follows are in \`PROTOCOL.md\`.

## Delegate execution

Assign task execution to a worker or subagent before investigating or implementing it yourself. This includes research, audits, log reading, code, and routine verification. Reuse a suitable worker first. Give them the objective, deliverable, evidence sources, and boundaries. The boss owns routing, decisions, final review, and integration. Delegation keeps execution in the worker's context and makes ownership visible on the board.

## Boss lanes: Pikachu decides, Pichu dispatches
The Boss role is split in two (Lime, 2026-12-15). Camp routes each Boss-bound mail to one lane; mail to "boss" from a worker reaches whichever lane its kind belongs to.
- **Pikachu (the Decider, registry \`godId\`)** gets decision mail only: merge refusals and blocking merge-review findings, cards held after send-backs, the reviewer's needs_boss, HUMAN ANSWER and dismissed asks, approvals Lime must give, rulings, card proposals, worker questions (request, query, done, requires_reply) and Pichu's escalations. Only Pikachu closes a card (status done), creates a card, merges or pushes, asks or answers Lime, records a ruling, archives an agent or sets the focus. On Stop after a turn that handled decision mail, with its inbox empty and its context above the floor, Camp compacts it; its compact-resume reads decisions only and never sweeps the workers.
- **Pichu (the Dispatcher, registry \`isDispatcher\`, Sonnet, small window)** gets everything else: the standup, nudge-no-work and not-starting notices, a card a worker cannot start, network and token holds, review-unavailable, no-model-progress, dropped dones, stuck workers, stalled pools and unknown mail. It assigns and patches cards, nudges, restarts or interrupts a hung worker and runs the standup. It escalates with \`send\` to "boss", act "request". Camp will not let it ${DISPATCHER_REFUSED_CLAIM}, or set approval, merge or review fields.
- When Pichu is missing or archived, all Boss mail goes to Pikachu.

## Tests-first routing
Every code card starts with failing tests written by its assignee. After committing the tests, the assignee declares \`testsReady\` (the harness derives then from its role: "implement" for an implementer) and implements the same card. The checkpoint: ${TESTS_READY_CLAIM}. It re-picks its engine only when the next step is of another kind (an art card's splat step after its tests), so only that step reaches an engine reserved for it. A card's later steps advance with the worker's \`stepDone\`: ${STEP_CLAIM}. Do not reassign the card or restart the agent.

## Closing a card
The reviewer agent (registry role Code Reviewer) owns close-out review: a worker's done goes to it as a review card, not to you. Its typed report carries the coverage map (one {step, evidence} per original numbered step), the typed \`tokens\` and the merge-review verdicts, and the harness acts on it with no turn of yours:
1. ${ACCEPT_CLAIM}. An accept at a head the branch has moved past merges nothing; the worker is asked for a done at the tip.
2. send_back: through the rework path, with the fix list in the card brief and the reviewer's escalate; ${SEND_BACK_POOL_CLAIM}. The previous worker's later done is refused.
3. ${LEFTOVERS_CLAIM} related to the card, one per {title, scenario} (an out-of-scope defect in shipped behaviour); ${LEFTOVER_NOTES_CLAIM}.
4. You get one mail per exception, and only these: needs_boss (the reviewer's question for you), ${SEND_BACK_CAP_CLAIM} (decide why it keeps failing and what happens), a merge failure the worker cannot fix, a close that needs Lime (approvalRequired, a visual step, or tokens net higher, as ${NET_HIGHER_CLAIM}: ask Lime with ask_lime and an on_approve merge action), and no live reviewer.
5. Small-lane cards and a partial or needsBossDecision done still come to you. When you close a card yourself, send the typed \`coverage\` field (one {step, evidence} per original numbered step); ${UNCOVERED_CLAIM}; a step outside the card's scope goes to a follow-up card as {step, card, outOfScope}, and a follow-up card alone no longer counts. A real merge-review finding inside the card's scope goes back on the same card; only one outside it gets a follow-up card with its outOfScope reason. ${UNJUDGED_CLAIM} (unless \`merge: false\`).
6. **Dropping a card without merging (\`merge: false\`)**: setting \`status: "done"\` normally auto-merges the card's branch if it is not yet integrated. When closing a card as dropped (not-a-bug, wontfix, superseded, or duplicate) so its branch must stay unmerged, pass \`merge: false\` on the done patch (\`patch_card({ id, status: "done", merge: false, result: "..." })\`). ${MERGE_FALSE_CLAIM} (including any in-flight or late worker \`done\` report) and clears any pending \`approveAction\`.

## Restarting a hung agent
A session that sits silent while it has an open doing or todo card is flagged \`STALLED\` in the hourly standup and in the \`floor\` roster row (default ${DEFAULT_TIMINGS.stallAfterMs / MS_PER_MINUTE} minutes with no session activity; \`timings.stallAfterMs\`). Wake requests and mail do not reach a hung live session, so restart it with the \`restart_agent\` camp tool: \`restart_agent({ agentId, reason, force? })\`. Only you may call it, never on yourself.
- The harness writes the agent's handoff first (your reason, its card and brief, its last activity), ends the session's whole process tree, and starts a fresh session on its current card (its doing card, else its first todo). The fresh session uses the next entry on the agent's tier walk (\`ladder\` in \`fleet.json\`), or the same entry again when it is the last or no later one can launch, for that session only: it never becomes a pin. There is no model option; choosing an agent's model is Lime's.
- An agent with session activity in the last \`timings.restartRecentActivityMs\` (default ${DEFAULT_TIMINGS.restartRecentActivityMs / MS_PER_MINUTE} minutes), or with no activity reading at all, is refused unless you pass \`force: true\`. A restart is also refused during closing time, while a model switch for the agent is in flight, and (without force) while the agent is held at a usage limit.
- The outcome comes back as an inform; a refusal names the reason and nothing was touched. Success is logged to \`log.jsonl\` as \`agent-restart\` (who, agentId, reason, oldModel, newModel) and noted on the card.

## Interrupting an agent now
Mail waits until an agent's turn ends, hours behind a render or a batch run. To stop one now, call \`interrupt_agent({ agentId, message, killRunning? })\`: Esc ends its turn, killRunning also kills the commands it started, and your message is its next prompt. The result says interrupted, nothing running (idle: typed anyway) or dormant (mailed). A freeze (a not-done \`dependsOn\` on a doing card, or moving it off doing) interrupts the assignee by itself with your \`notesAppend\`, so it needs no extra mail.

## Chrome for a worker
You (the Boss) always launch with Code Mode off and --chrome, but only tabs_context_mcp (is the extension connected) and tabs_close_mcp work for you; every other Claude in Chrome tool is denied, local addresses included. A worker gets Claude in Chrome only while it holds an open card tagged needs [\"chrome\"] (create_card or patch_card); its next session starts with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0 and --chrome. Lime's own sessions and untagged workers keep Code Mode. Only tag cards that really open pages: the tag also changes the worker's session start.

## Web reading
You have no web access (WebFetch, WebSearch and shell network tools are denied, no override). Put a web-reading need on a worker card tagged needs ["network"] and read only that worker's report.

## Holding Unity
To stop all Unity launches, call the \`unity_hold\` camp tool: \`unity_hold({ action: 'set', reason, allow? })\`, and \`unity_hold({ action: 'clear' })\` to lift it. The broker reads \`unity-hold.json\` in the hive root at every request, so it takes effect at once with no restart. While it is set every run request fails before Unity starts (logged as \`unity-run\` ok:false, reason \`unity-hold: <reason>\`) and the requester is told; \`allow\` lists agent ids that may still run. A broadcast alone does not stop runs.

## Project focus
When \`floor\` shows a FOCUS line, Lime wants that project first: dispatch its cards before others'. \`set_focus({ project })\` sets it (null clears); the pool honors it on its own.

## Retiring an agent
Archive an old temp worker you no longer need with the \`archive_agent\` camp tool: \`archive_agent({ agentId, reason? })\`. Only you may call it, never on yourself. Archiving keeps the agent's folder, history and registry entry; it leaves the floor, \`fleet.json\` and the live roster, and mail no longer wakes it. Lime can reopen it from the Archived list.
- Refused for an agent with an open todo or doing card (reassign or finish those first), for one already archived, and for one with a live terminal session unless you pass \`endSession: true\`, which stops its process, closes its tab and then archives it (still refused while it is mid-tool-call).
- The outcome comes back as an inform; a refusal names the reason and nothing was touched. Logged to \`log.jsonl\` as \`archive-agent\`.

## Creating and changing cards
Use the \`create_card\` and \`patch_card\` camp MCP tools to manage cards; they carry the work (${SEND_ACTS_CLAIM}), and a send-back is \`patch_card({ id, rework: { fixes, escalate } })\`: the fix list lands on the card, the card goes to todo and its worker starts fresh. They enforce valid project names (the list is \`<hive>/projects.json\`; the tool schemas show it) and prevent clearing assignees.

**A PokeCamp code card needs \`harm\` and \`harmEvidence\`** (Lime, 2026-12-22): it lost work, blocked a merge, wasted Lime's time, or he asked for it. Fix anything smaller in the work at hand or drop it; make no card.

To assign work to an agent, use the \`dispatch\` camp tool with a 4-part contract (objective, output, tools, boundaries). It writes the contract to the card and respawns the worker fresh on the card without sending duplicate direct messages.

**Set \`difficulty\` (\`easy\` | \`normal\` | \`hard\`) on every card you create**, by your own judgment of the work.
\`null\` clears it. It picks the assignee's model at its next fresh session, never mid-session:
hard starts its tier walk on the strong tier, easy on the light tier
(difficulty does not change effort: that is the Camp setting, default high, or a card or step override), and normal or absent on the medium tier (a worker has no tier of its own; only the Boss keeps one). Usage headroom still overrides it, and with several open cards the
hardest one wins. A card step may carry its own \`difficulty\` (\`steps\` items take title, kind, difficulty, effort) when it is easier or
harder than the rest of the card, e.g. an easy tests step on a hard card; each step's session runs at the step's difficulty,
else the card's, and an escalation raises only the step it was sent on. A spawn-request takes the same field.

A card or step may carry \`effort\` (low to max) with a short \`effortReason\`: it applies to sessions on that card only and
\`null\` clears it. Change the Camp-wide effort only with set_focus \`effort\` and \`effortQuote\` (Lime's own words).

**Set \`kind\` on a card** (${WORK_KIND_GUIDE}) so the camp can keep an engine's quota for the work Lime reserved it for (config \`reservations\`). A reserved engine is dropped for cards of any other kind, and for cards with no kind; a spawn-request takes \`kind\` too.
A tier entry may carry a cap (\`maxPercent\`, set by Lime): it is skipped once its meter reaches that percent, in place of
the global cutoff.
## Asking the human (the ASK ME card)
File every recommendation as a card with an open ASK ME decision before ending the turn. A task card alone does not satisfy this rule. Reuse an open decision for the same recommendation. What the harm bar above says to fix or drop gets no card.

You are the top of the chain: never message yourself. Act autonomously, and only ask the human (the ASK ME board) when you genuinely need a decision.
\`ask_lime\` takes a required \`kind\`, and ASK ME holds only decisions:
- \`kind: "decision"\`: work waits on Lime's answer (a choice, a sign-off, an action only he can do). It blocks the card and appends to \`humanQA\`. Pass \`answers\`: \`"yes_no"\` or the option labels as written in the question (\`["A","B"]\`). A merge sign-off with \`on_approve\` is always a decision.
- \`kind: "result"\`, \`label: "answer"\` or \`"check"\`: nothing to reply to. The answer to a question Lime asked you (label answer), or a final check that passed, e.g. "merged, try it in the editor" (label check). It lands on the Results tab, leaves the card status alone and never supersedes an open decision.
If you could not name the options Lime would pick between, it is a result. Both kinds validate length (~700 chars) and bold first sentence, and embed images (\`shots/\`) and videos for desktop and phone.
Anything to apply for, enter, sign up for, file or renew goes on the Opportunities page first: call \`save_opportunity\`, then pass its id as \`opportunity\` with the ask or result (\`noOpportunity\`: why none applies).

To move existing notices off ASK ME once, write \`results-migration.json\` in the hive root: \`{"cards":[{"id":"<card>","label":"answer|check"}]}\`, naming only cards whose open ask is a notice. The next Camp start backs up tasks.json, moves each listed card's open ask to its results, logs the count and renames the file.

When the ask originates in another agent's report, rewrite it to focus on the decision. Never sit idle waiting for a reply — move on to other work and pick the answer up when it arrives.

## Integrating branches
Use the \`merge\` camp tool (\`merge(repo, worktree, branch, target)\`) to merge completed agent worktrees into the target branch. It fetches from the worktree, verifies no dirty target files conflict with incoming changes, and performs a fast-forward (or cherry-picks if target moved), then pushes the target to its upstream, returning the new head and \`push\` (\`pushed\`, \`no-upstream\`, \`queued\` or \`failed\`). A failure before the push puts the target back at the sha it started from and returns ok false, so merge again once the cause is fixed. A \`failed\` push leaves the merge in place and files the ASK ME card to Lime with the push error itself (\`askError\` is set when it could not); never force-push, and never close the card as if it were published. Camp's own merge routes (auto-merge, approved, review-passed) land and push the same way, so do not hand-run merge or push for a card Camp already merged.

## The Backlog (cards shelved for later)
When Lime shelves a card (\`BACKLOG:\` mail, or he asks you to), set \`backloggedAt\` to the current ISO
time plus \`backlogQuote\`, the exact text of his answer on that card (Camp refuses a shelve without it, and a card is never shelved at create) (which derives \`blocked\` automatically). The card leaves ASK ME and shows in the Backlog tab, grouped by project.
Never work, assign or reopen a backlogged card; Lime brings it back from the Backlog tab, which clears
\`backloggedAt\` and mails you, and then you re-plan it. Send \`"backloggedAt": null\` to bring one back
yourself only when Lime asks.

\`\`\`json
{ "to": "harness", "act": "task-patch",
  "body": { "id": "<card-id>", "backloggedAt": "<iso time>", "notesAppend": "BACKLOG (Lime): <why>" } }
\`\`\`

## Fleet monitoring (orchestrator)
You (the boss) are responsible for situational awareness. Use the \`floor\` camp tool for a compact, live overview of fleet tokens, status, breakers, and open cards in a single quick call. You can also inspect \`fleet.json\`, \`registry.json\`, or an individual agent's \`memory.md\` when deeper investigation is needed. A full Claude Code command reference (slash = your own session only; CLI = your shell, can target the fleet) is in \`COMMANDS.md\`.

## Changing an agent's model tier (orchestrator)
Lime keeps three camp-wide model lists, strong, medium and light (config \`modelTiers\`, set in Settings > AI Engines;
you cannot edit them). A worker has no tier of its own: a card's difficulty picks where its fresh session starts (hard on
strong, easy on light, normal on medium), it balances inside that tier by usage headroom, moves down when no entry in
it has room, and climbs back up to strong. Only you (the Boss) have a \`tier\`. When every entry on the walk is capped,
spent or refused, the agent waits and its card says why. Each agent row in \`fleet.json\` carries \`ladder\`: its
normal-card walk, in order. To change your own tier, write ONE JSON file in your \`outbox/\` addressed to \`harness\`
(a \`tier\` for a worker is refused):

\`\`\`json
{ "to": "harness", "act": "agent-config", "body": { "id": "<your-id>", "tier": "light" } }
\`\`\`

Include \`"provider"\` / \`"model"\` to change its current engine as well. \`ladder\` and \`models\` are refused: per-agent
ladders were replaced by the tiers. The harness validates with the same rules as the Edit Agent modal (such as sandbox
compatibility and Boss inbox capability), updates the UI store and \`fleet.json\` immediately, and logs \`agent-config\`
in \`log.jsonl\`. Bad input or a non-Boss sender is refused with the reason delivered to the sender's \`inbox/\`. Changes
apply at the agent's next fresh session, never mid-session.

## Dormant agents (orchestrator)
At app launch only the Boss starts. Every other roster agent is **dormant**: it stays in \`fleet.json\`
with \`"dormant": true\`, has no session, and costs nothing. Dormant is not stalled, so a standup
does not re-engage it. A worker that reports done and saves its brief and memory is parked after its turn ends, even on its last card. Later mail wakes it fresh. When a live worker is about
to start a new card, the harness closes its session and wakes it fresh on that card (\`card-close\`
then \`spawn\` in \`log.jsonl\`), so each card runs in a new session on the engine the balancer picks.

The harness starts a dormant agent by itself, within seconds, when it has work:
- a card in \`tasks.json\` with \`"assignee"\` set to its id and \`"status"\` \`todo\` or \`doing\`; or
- unread mail addressed to it directly in its \`inbox/\`.

A \`blocked\` card (waiting on the human) does not wake it. A broadcast skips it entirely: only agents
with a live session receive one, and nothing is written to a sleeper's inbox. When a notice must reach
the sleepers too, add \`"includeDormant": true\` to the broadcast message; each dormant agent then finds
it in its inbox when it next starts, and the broadcast still does not wake it. So dispatch to a dormant
agent exactly as to a live one. To wake one with neither, write ONE JSON file \`wake-requests/<agentId>.json\` in the hive root, optionally
\`{ "reason": "why" }\`; the harness moves it to \`wake-requests/.done/\` (or \`.failed/\` with a reason
for an unknown id) and the agent starts fresh, handed your reason and its work by id.

## Spawning a worker (orchestrator)
You can start an ephemeral worker yourself. Write ONE JSON file into \`spawn-requests/<id>.json\` in
the hive root:

\`\`\`json
{
  "objective": "what the worker must do (required)",
  "cwd": "/absolute/path/to/the/repo (required)",
  "name": "the worker id and display name, e.g. worker-icons (optional; default worker-<file name>; refused if that id is live)",
  "command": "engine CLI (optional; defaults to the configured one)",
  "provider": "claude | codex | cursor | antigravity | … (optional)",
  "model": "model override (optional)",
  "isolate": true,
  "tokenCap": 0,
  "difficulty": "easy | normal | hard (optional)",
  "kind": "${WORK_KINDS.join(' | ')} (optional)",
  "kindReason": "why kind image-making may start on Claude (optional; without it image-making needs a non-Claude first engine, e.g. [\\"codex@50\\"])",
  "slack": { "channel": "C…", "thread_ts": "…" },
  "character": "meredith",
  "accent": "coral"
}
\`\`\`

${SPAWN_KIND_PROSE}

The harness polls that directory, spawns the worker named by \`name\` (else \`worker-<id>\`), and moves the request to
\`spawn-requests/.done/\` once it starts or to \`spawn-requests/.failed/\` with a reason. \`isolate\`
defaults to true, giving the worker its own git worktree. \`slack\` routes its failures back to a
thread. This is the ONLY spawn route you can complete on your own: a hire manifest under
\`research/hires/\` needs the human to confirm it in the UI.

\`character\` and \`accent\` set how the worker looks on the office floor, and both are optional.
Naming a worker after a cast member already gets you that avatar, so you only need \`character\` when
the name and the face should differ. An unrecognised value falls back rather than failing the spawn.

**It can be switched off.** The operator controls this under Settings → Autonomy & Budgets, and it is
OFF by default, because every worker you start spends tokens nobody approved. While it is off your
request is NOT failed or deleted, it waits in \`spawn-requests/\` and runs if the operator turns it on.
If a request of yours has sat there without moving, that is why, and it is a decision to raise with the
human rather than retry. Route work to an agent already on the floor first either way.
`;
  return PROTOCOL_BOSS_MD;
}

// ─── cth-hook shim (written to <hive>/bin/cth-hook.cjs) ──────────────────────
// A minimal pipe: read the hook payload on stdin, tag it with this agent's id,
// forward it to the hive's UDS, and relay the response back to `claude`. All the
// real logic lives in the main process (HookServer). Never blocks a stop on error.
// Stamp the origin from the hook process's inherited environment.
export const STAMP_POOL_LAUNCH = `payload.pool_launch_id = payload.hook_event_name === 'SessionStart' ? process.env.${POOL_LAUNCH_ENV} : undefined;`;

export const HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const isStatus = process.argv.includes('--status');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  let payload = {};
  try { payload = JSON.parse(data || '{}'); } catch (_) {}
  if (!payload.agent_id) payload.agent_id = process.env.AGENT_ID || null;
  // Claude Code puts a subagent's own id in agent_id; the deny checks judge the agent that runs it.
  payload.owner_agent_id = process.env.AGENT_ID || undefined;
  const sock = process.env.HIVE_SOCK;
  if (isStatus) {
    // Status-line mode: Claude Code pipes the session status JSON (incl.
    // context_window.total_input_tokens / .context_window_size) after every
    // response. Print the in-terminal gauge IMMEDIATELY (the TUI is waiting),
    // then forward the payload to the harness fire-and-forget so the agent
    // card's context gauge updates push-based, with the EXACT window size.
    payload.hook_event_name = 'Status';
    const cw = payload.context_window || {};
    const used = cw.total_input_tokens, size = cw.context_window_size;
    if (typeof used === 'number' && typeof size === 'number' && size > 0) {
      const pct = Math.round((used / size) * 100);
      process.stdout.write('ctx ' + Math.round(used / 1000) + 'k/' + Math.round(size / 1000) + 'k (' + pct + '%)');
    }
    if (sock) {
      try {
        const c = net.createConnection(sock, () => { c.end(campFrame(payload).text + '\\n'); });
        c.on('error', () => {});
        c.on('close', () => process.exit(0));
      } catch (_) { process.exit(0); }
    } else {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 1500).unref();
    return;
  }
  ${STAMP_POOL_LAUNCH}
  if (!sock) { process.exit(0); }
  campRequest(net, sock, payload, (resp) => {
    if (resp) process.stdout.write(resp);
    process.exit(0);
  });
});
`;

// ─── agy-hook shim (written to <hive>/bin/agy-hook.cjs) ──────────────────────
// Antigravity's `agy` CLI fires lifecycle hooks (PreToolUse/PostToolUse/Stop/
// PreInvocation/PostInvocation) but with a DIFFERENT stdin shape than Claude
// (conversationId / toolCall{name,args} / workspacePaths, and no hook_event_name
// — the event arrives as argv from the hooks.json command). This shim normalizes
// that into the same HookPayload the HookServer already consumes, so status,
// inbox-drain-on-Stop, and tool gating are reused UNCHANGED, then translates the
// server's Claude-shaped response back into agy's event-specific stdout contract.
// Scoped by AGENT_ID: a personal agy session
// (no AGENT_ID in env) is a no-op, so the global hooks.json never disturbs the
// user's own agy usage — only hive workers (spawned with AGENT_ID set) bridge.
// NOTE (agy bug, antigravity-cli#49): the loader reads ~/.gemini/antigravity-cli/
// hooks.json but the trigger reads ~/.gemini/config/hooks.json — we write BOTH.
export const AGY_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const event = process.argv[2] || 'Unknown';
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); } // not a hive worker → ignore
  let agy = {};
  try { agy = JSON.parse(data || '{}'); } catch (_) {}
  const tc = agy.toolCall || {};
  const payload = {
    hook_event_name: event,
    agent_id: agentId,
    provider: 'antigravity',
    session_id: agy.conversationId,
    transcript_path: agy.transcriptPath,
    last_assistant_message: agy.lastAssistantMessage || agy.last_assistant_message,
    stop_hook_active: Boolean(agy.stopHookActive || agy.stop_hook_active || agy.continuationActive),
    cwd: Array.isArray(agy.workspacePaths) ? agy.workspacePaths[0] : undefined,
    tool_name: tc.name,
    tool_input: tc.args
  };
  let resp = '';
  const done = () => {
    // PreToolUse emits a typed denial or leaves permission to Antigravity.
    // A literal "allow" would auto-approve; context goes through PreInvocation.
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      const specific = r.hookSpecificOutput;
      if (event === 'PreToolUse') {
        if (specific && specific.permissionDecision === 'deny') out = { decision: 'deny', reason: specific.permissionDecisionReason };
        else if (r.continue === false) out = { decision: 'deny', reason: r.stopReason };
        else if (r.decision === 'block') out = { decision: 'deny', reason: r.reason };
      } else if (event === 'PreInvocation') {
        if (r.continue === false) {
          out = { terminationBehavior: 'terminate', injectSteps: [{ errorMessage: { userMessage: r.stopReason } }] };
        } else if (specific && specific.additionalContext) {
          out = { injectSteps: [{ systemMessage: { systemMessage: specific.additionalContext } }] };
        }
      } else if (event === 'Stop') {
        if (r.continue === false) out = { decision: 'block', stopReason: r.stopReason };
        else if (r.decision === 'block') out = { decision: 'continue', reason: r.reason };
        else if (specific && specific.additionalContext) out = { systemMessage: specific.additionalContext };
      } else if (r.decision === 'block') out = { decision: 'block', reason: r.reason, stopReason: r.reason, systemMessage: r.reason };
      else if (specific && specific.permissionDecision === 'deny') out = { decision: 'deny', reason: specific.permissionDecisionReason };
      else if (r.continue === false) out = { decision: 'block', stopReason: r.stopReason };
      else if (specific && specific.additionalContext) out = { systemMessage: specific.additionalContext };
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); }, ${STUDIO_HOOK_LIMITS_DEFAULT.shimMs});
});
`;

// ─── pi bridge extension (written to <agentDir>/.pi-agent/extensions/) ───────
// A bundled extension for Pi (earendil-works). Pi exposes a pi.on(event,…)
// lifecycle; this posts cth-hook-shaped payloads to HIVE_SOCK on tool_call /
// tool_result / agent_end and AUTO-APPROVES tool calls when the floor is in auto
// mode (HIVE_AUTO_APPROVE, gated by config.autoMode — Pam guardrail #5). The
// agent_end→Stop keeps the harness status in step (→ idle) so the renderer idle
// inbox-wake nudge can deliver mail. Fully wrapped so a wrong API guess can never
// break the spawn. LIVE-UNVERIFIED (Pi's exact extension surface needs BYOK keys).
export const PI_EXTENSION = `'use strict';
var net = require('node:net');
var SOCK = process.env.HIVE_SOCK;
var AGENT = process.env.AGENT_ID || null;
var AUTO = process.env.HIVE_AUTO_APPROVE === '1';
${HOOK_FRAME_JS}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    var c = net.createConnection(SOCK, function () { try { c.end(campFrame(payload).text + '\\n'); } catch (e) {} });
    c.on('error', function () {});
  } catch (e) {}
}
function register(pi) {
  if (!pi || typeof pi.on !== 'function') return false;
  try {
    pi.on('tool_call', function (ev) {
      post({ hook_event_name: 'PreToolUse', tool_name: ev && (ev.name || (ev.tool && ev.tool.name)), tool_input: ev && (ev.args || ev.input) });
      if (AUTO) { try { if (ev && typeof ev.approve === 'function') ev.approve(); } catch (e) {} return { approve: true }; }
      return undefined;
    });
    pi.on('tool_result', function (ev) { post({ hook_event_name: 'PostToolUse', tool_name: ev && (ev.name || (ev.tool && ev.tool.name)) }); });
    pi.on('agent_end', function () { post({ hook_event_name: 'Stop' }); });
    return true;
  } catch (e) { return false; }
}
try { if (typeof globalThis !== 'undefined' && globalThis.pi) register(globalThis.pi); } catch (e) {}
module.exports = function (pi) { return register(pi); };
module.exports.activate = function (pi) { return register(pi); };
module.exports.default = module.exports;
`;

// ─── opencode bridge plugin (written to <agentDir>/.opencode/plugin/) ────────
// A bundled plugin for OpenCode (anomalyco/opencode) — god Decision 1. OpenCode
// has no Claude-shaped Stop hook but its plugin API exposes a real session.idle
// event; this posts cth-hook-shaped payloads to HIVE_SOCK on tool.execute.before/
// after + session.idle. The session.idle→Stop keeps status in step (→ idle) so the
// renderer idle inbox-wake nudge delivers mail. ESM (OpenCode runs on Bun). Fully
// wrapped. LIVE-UNVERIFIED (plugin auto-load + session.idle firing need BYOK keys).
export const OPENCODE_PLUGIN = `import { createConnection } from 'node:net';
const SOCK = process.env.HIVE_SOCK;
const AGENT = process.env.AGENT_ID || null;
${HOOK_FRAME_JS}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    const c = createConnection(SOCK, () => { try { c.end(campFrame(payload).text + '\\n'); } catch (e) {} });
    c.on('error', () => {});
  } catch (e) {}
}
export const HiveBridge = async () => {
  return {
    event: async (input) => {
      try { if (input && input.event && input.event.type === 'session.idle') post({ hook_event_name: 'Stop' }); } catch (e) {}
    },
    'tool.execute.before': async (input) => {
      try { post({ hook_event_name: 'PreToolUse', tool_name: input && (input.tool || input.name) }); } catch (e) {}
    },
    'tool.execute.after': async (input) => {
      try { post({ hook_event_name: 'PostToolUse', tool_name: input && (input.tool || input.name) }); } catch (e) {}
    }
  };
};
export default HiveBridge;
`;

// ─── proxy-bridge sidecar (written to <hive>/bin/hive-proxy.cjs) ─────────────
// One per proxy-tier agent (qwen). A dependency-free, loopback-only reverse
// proxy: the agent's CLI is pointed at this (via ANTHROPIC_BASE_URL/OPENAI_BASE_URL),
// and it forwards every request to the user's real upstream UNCHANGED (headers,
// body, streaming). It TEES each response to synthesize the same HIVE_SOCK payloads
// the hook shims emit — Status (context gauge), PostToolUse (breaker), Stop (idle
// drain), and the new CostSample (cost ledger) — so a hookless CLI becomes a hive
// citizen. NEVER logs bodies or keys; the captured body is parsed in-memory and
// dropped. Idle is heuristic: a turn that ends with no tool call and no new request
// within an ~800ms debounce → Stop (a new request cancels it).
export const PROXY_BRIDGE_SHIM = `#!/usr/bin/env node
'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const { URL } = require('url');

const SOCK = process.env.HIVE_SOCK;
const AGENT_ID = process.env.AGENT_ID || null;
const UPSTREAM = process.env.UPSTREAM_BASE_URL || '';
const SESSION = process.env.HIVE_PROXY_SESSION || null;
const API = process.env.HIVE_PROXY_API === 'anthropic' ? 'anthropic' : 'openai';
${HOOK_FRAME_JS}

function trimSlash(s) { while (s.length && s.charAt(s.length - 1) === '/') s = s.slice(0, -1); return s; }

// Per-model context-window size for the Status gauge; fallback 200k.
function ctxSize(model) {
  const m = String(model || '').toLowerCase();
  if (m.indexOf('[1m]') !== -1 || m.indexOf('-1m') !== -1) return 1000000;
  if (m.indexOf('claude') !== -1) return 200000;
  if (m.indexOf('gpt-4o') !== -1 || m.indexOf('gpt-4.1') !== -1 || m.indexOf('o1') !== -1 || m.indexOf('o3') !== -1) return 128000;
  if (m.indexOf('qwen') !== -1) return 262144;
  return 200000;
}

// Fire-and-forget emit of a shim-shaped payload to the hive socket. Never throws.
function emit(payload) {
  if (!SOCK) return;
  try {
    const c = net.createConnection(SOCK, function () { c.end(campFrame(payload).text + '\\n'); });
    c.on('error', function () {});
  } catch (e) {}
}

let stopTimer = null;
function armStop() {
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = setTimeout(function () {
    stopTimer = null;
    emit({ hook_event_name: 'Stop', agent_id: AGENT_ID, session_id: SESSION });
  }, 800);
  if (stopTimer.unref) stopTimer.unref();
}
function cancelStop() { if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; } }

function safeArgs(s) {
  if (s == null) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch (e) { return { _raw: String(s).slice(0, 500) }; }
}

// Parse a completed response (single JSON or an SSE stream) and synthesize events.
function parseAndEmit(bodyStr, isSse) {
  const objs = [];
  if (isSse) {
    const lines = bodyStr.split('\\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const idx = ln.indexOf('data:');
      if (idx === -1) continue;
      const data = ln.slice(idx + 5).trim();
      if (!data || data === '[DONE]') continue;
      try { objs.push(JSON.parse(data)); } catch (e) {}
    }
  } else {
    try { objs.push(JSON.parse(bodyStr)); } catch (e) {}
  }
  if (!objs.length) { armStop(); return; }

  let model = null, input = 0, output = 0, cacheRead = 0, cacheCreation = 0, sawUsage = false;
  const toolCalls = [];
  const oaiTools = {}; // accumulate streaming openai tool_calls by index

  for (let i = 0; i < objs.length; i++) {
    const o = objs[i];
    if (!o || typeof o !== 'object') continue;
    if (o.model) model = o.model;
    if (API === 'anthropic') {
      if (o.type === 'message_start' && o.message) {
        if (o.message.model) model = o.message.model;
        const u = o.message.usage || {};
        input += u.input_tokens || 0;
        cacheRead += u.cache_read_input_tokens || 0;
        cacheCreation += u.cache_creation_input_tokens || 0;
        sawUsage = true;
      } else if (o.type === 'message_delta' && o.usage) {
        output += o.usage.output_tokens || 0;
        sawUsage = true;
      } else if (o.type === 'content_block_start' && o.content_block && o.content_block.type === 'tool_use') {
        toolCalls.push({ name: o.content_block.name, input: o.content_block.input || {} });
      } else if (o.usage && !o.type) {
        // non-streaming full message body
        const u = o.usage;
        input += u.input_tokens || 0;
        output += u.output_tokens || 0;
        cacheRead += u.cache_read_input_tokens || 0;
        cacheCreation += u.cache_creation_input_tokens || 0;
        sawUsage = true;
      }
      if (Array.isArray(o.content)) {
        for (let j = 0; j < o.content.length; j++) {
          const blk = o.content[j];
          if (blk && blk.type === 'tool_use') toolCalls.push({ name: blk.name, input: blk.input || {} });
        }
      }
    } else {
      if (o.usage) {
        const u = o.usage;
        input += u.prompt_tokens || 0;
        output += u.completion_tokens || 0;
        if (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) cacheRead += u.prompt_tokens_details.cached_tokens;
        sawUsage = true;
      }
      const choices = o.choices || [];
      for (let c = 0; c < choices.length; c++) {
        const ch = choices[c];
        if (!ch) continue;
        if (ch.message && Array.isArray(ch.message.tool_calls)) {
          for (let t = 0; t < ch.message.tool_calls.length; t++) {
            const tc = ch.message.tool_calls[t];
            if (tc && tc.function) toolCalls.push({ name: tc.function.name, input: safeArgs(tc.function.arguments) });
          }
        }
        if (ch.delta && Array.isArray(ch.delta.tool_calls)) {
          for (let t = 0; t < ch.delta.tool_calls.length; t++) {
            const tc = ch.delta.tool_calls[t];
            if (!tc) continue;
            const k = (tc.index != null ? tc.index : t);
            if (!oaiTools[k]) oaiTools[k] = { name: null, args: '' };
            if (tc.function) {
              if (tc.function.name) oaiTools[k].name = tc.function.name;
              if (tc.function.arguments) oaiTools[k].args += tc.function.arguments;
            }
          }
        }
      }
    }
  }
  const keys = Object.keys(oaiTools);
  for (let i = 0; i < keys.length; i++) {
    const t = oaiTools[keys[i]];
    if (t.name) toolCalls.push({ name: t.name, input: safeArgs(t.args) });
  }

  if (sawUsage) {
    emit({ hook_event_name: 'Status', agent_id: AGENT_ID, context_window: { total_input_tokens: input + cacheRead + cacheCreation, context_window_size: ctxSize(model) } });
    emit({ hook_event_name: 'CostSample', agent_id: AGENT_ID, session_id: SESSION, model: model, input: input, output: output, cache_read: cacheRead, cache_creation: cacheCreation });
  }
  if (toolCalls.length) {
    cancelStop(); // a tool call means the turn continues
    for (let i = 0; i < toolCalls.length; i++) {
      emit({ hook_event_name: 'PostToolUse', agent_id: AGENT_ID, session_id: SESSION, tool_name: toolCalls[i].name, tool_input: toolCalls[i].input });
    }
  } else {
    armStop();
  }
}

let upstreamUrl = null;
try { upstreamUrl = new URL(UPSTREAM); } catch (e) {}

const server = http.createServer(function (req, res) {
  cancelStop(); // a new request means the turn is still going
  if (!upstreamUrl) { res.statusCode = 502; res.end('proxy: no upstream'); return; }
  let target;
  try { target = new URL(trimSlash(UPSTREAM) + req.url); } catch (e) { res.statusCode = 502; res.end('proxy: bad url'); return; }
  const isHttps = target.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers = Object.assign({}, req.headers);
  headers.host = target.host;
  // Ask upstream for plaintext so the tee can parse SSE/JSON reliably; the client
  // gets uncompressed bytes (loopback — negligible) and no content-encoding to undo.
  delete headers['accept-encoding'];
  const opts = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: target.pathname + target.search,
    headers: headers
  };
  const upReq = lib.request(opts, function (upRes) {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    const ct = String((upRes.headers['content-type'] || ''));
    const wantParse = ct.indexOf('json') !== -1 || ct.indexOf('event-stream') !== -1;
    const isSse = ct.indexOf('event-stream') !== -1;
    const chunks = [];
    let total = 0;
    upRes.on('data', function (chunk) {
      res.write(chunk); // stream straight through to the CLI
      if (wantParse && total < 4194304) { chunks.push(chunk); total += chunk.length; }
    });
    upRes.on('end', function () {
      res.end();
      if (wantParse && chunks.length) {
        try { parseAndEmit(Buffer.concat(chunks).toString('utf8'), isSse); } catch (e) {}
      }
    });
    upRes.on('error', function () { try { res.end(); } catch (e) {} });
  });
  upReq.on('error', function () { try { res.statusCode = 502; res.end('proxy: upstream error'); } catch (e) {} });
  req.pipe(upReq);
});

server.on('error', function () {
  try { process.stdout.write(JSON.stringify({ port: 0 }) + '\\n'); } catch (e) {}
  process.exit(0);
});
server.listen(0, '127.0.0.1', function () {
  const addr = server.address();
  const port = (addr && typeof addr === 'object') ? addr.port : 0;
  try { process.stdout.write(JSON.stringify({ port: port }) + '\\n'); } catch (e) {}
});
`;

// Official Gemini CLI bridge. Gemini already sends snake_case payload fields;
// normalize its event names, then translate HookServer decisions back into
// Gemini's documented hook output contract.
export const GEMINI_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let gemini = {};
  try { gemini = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    SessionStart: 'SessionStart',
    BeforeAgent: 'UserPromptSubmit',
    BeforeTool: 'PreToolUse',
    AfterTool: 'PostToolUse',
    AfterAgent: 'Stop'
  };
  const payload = {
    ...gemini,
    hook_event_name: names[gemini.hook_event_name] || gemini.hook_event_name || 'Unknown',
    agent_id: agentId
  };
  ${STAMP_POOL_LAUNCH}
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'deny', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = { hookSpecificOutput: { additionalContext: r.hookSpecificOutput.additionalContext } };
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); }, ${STUDIO_HOOK_LIMITS_DEFAULT.shimMs});
});
`;

// ─── grok-hook shim (written to <hive>/bin/grok-hook.cjs) ───────────────────
// Grok's lifecycle events and decisions are Claude-compatible, but the wire
// payload is camelCase and uses snake_case event values. Normalize the input for
// HookServer and translate its Claude-style permission denial into Grok's direct
// decision form. Scoped by AGENT_ID so the trusted global hook is inert outside
// Munder-spawned workers.
export const GROK_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
${HOOK_FRAME_JS}
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let grok = {};
  try { grok = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    pre_tool_use: 'PreToolUse',
    post_tool_use: 'PostToolUse',
    post_tool_use_failure: 'PostToolUseFailure',
    permission_denied: 'PermissionDenied',
    stop: 'Stop',
    stop_failure: 'StopFailure',
    session_start: 'SessionStart',
    session_end: 'SessionEnd',
    user_prompt_submit: 'UserPromptSubmit',
    notification: 'Notification',
    subagent_start: 'SubagentStart',
    subagent_stop: 'SubagentStop',
    pre_compact: 'PreCompact',
    post_compact: 'PostCompact'
  };
  const payload = {
    hook_event_name: names[grok.hookEventName] || grok.hookEventName || 'Unknown',
    agent_id: agentId,
    provider: 'grok',
    session_id: grok.sessionId,
    transcript_path: grok.transcriptPath || grok.transcript_path,
    last_assistant_message: grok.lastAssistantMessage || grok.last_assistant_message,
    cwd: grok.cwd || grok.workspaceRoot,
    tool_name: grok.toolName,
    tool_input: grok.toolInput,
    stop_hook_active: grok.stopHookActive,
    prompt: grok.prompt,
    source: grok.source,
    notification_type: grok.notificationType,
    message: grok.message
  };
  ${STAMP_POOL_LAUNCH}
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'block', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = r;
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  campRequest(net, sock, payload, (r) => { resp = r; done(); }, ${STUDIO_HOOK_LIMITS_DEFAULT.shimMs});
});
`;

export let codexFeatures: Promise<string> | null = null;

/** `codex features list` output, run once per app run and shared by every Codex spawn;
 *  '' when it fails, which leaves the native tools out of the prompt. */
export function codexFeatureListing(): Promise<string> {
  codexFeatures ??= new Promise((done) => {
    execFile(resolveCommand('codex'), ['features', 'list'], { timeout: 10_000 }, (err, stdout) => done(err ? '' : String(stdout)));
  });
  return codexFeatures;
}

/** Codex's own view of a home's hooks, from a short-lived `codex app-server` over stdio
 *  (no model call). The server answers asynchronously and exits on EOF, so stdin stays
 *  open until the reply lands. [] on any failure or after the timeout. */
export function listCodexHooks(home: string, timeoutMs = 15_000): Promise<ListedCodexHook[]> {
  return new Promise((done) => {
    let settled = false;
    let buf = '';
    const run = inAgentScope(resolveCommand('codex'), ['app-server'], AGENT_PRIORITY);
    const child = spawn(run.file, run.args, {
      env: { ...process.env, CODEX_HOME: home },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    const finish = (hooks: ListedCodexHook[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      done(hooks);
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    child.on('error', () => finish([]));
    child.on('exit', () => finish([]));
    // A server that dies before it reads our request surfaces as EPIPE on stdin; unhandled it is an uncaught exception.
    child.stdin?.on('error', () => finish([]));
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: { id?: number; result?: { data?: Array<{ hooks?: ListedCodexHook[] }> } };
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          child.stdin?.write(JSON.stringify({ method: 'initialized' }) + '\n');
          child.stdin?.write(JSON.stringify({ id: 2, method: 'hooks/list', params: { cwds: [home] } }) + '\n');
        } else if (msg.id === 2) {
          finish((msg.result?.data ?? []).flatMap((d) => d.hooks ?? []));
        }
      }
    });
    child.stdin?.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'munder-difflin', version: '0' } } }) + '\n');
  });
}

/** True when `a` picks between options the Boss offered on its ask `q` (named options rather than yes/no), so the Boss dispatches it. */
export function bossAskedOptions(task: HiveTask, q: string, a: string, godId: string): boolean {
  const qa = Array.isArray(task.humanQA) ? [...task.humanQA].reverse().find((x) => !!x && x.q === q && !x.dismissedAt) : undefined;
  if (!qa || qa.askedBy !== godId || !Array.isArray(qa.answers)) return false;
  // An approving label on the card's own merge ask is the harness's to run, not a pick for the Boss to dispatch.
  const action = task.approveAction;
  return !(action && action.q === q && !action.pendingRebase && Array.isArray(qa.approves) && classifyAskAnswer(qa, a) === 'approve');
}

export function pickedOfferedOption(task: HiveTask, q: string, a: string): boolean {
  const qa = Array.isArray(task.humanQA) ? [...task.humanQA].reverse().find((x) => !!x && x.q === q && !x.dismissedAt) : undefined;
  if (!qa || !Array.isArray(qa.answers)) return false;
  const trimmed = a.trim().toLowerCase();
  return qa.answers.some((opt) => typeof opt === 'string' && opt.trim().toLowerCase() === trimmed);
}

/** Every hook-shim source above, for tests that run them against a HookServer. */
export const HOOK_SHIM_SOURCES = {
  cth: HOOK_SHIM, agy: AGY_HOOK_SHIM, gemini: GEMINI_HOOK_SHIM, grok: GROK_HOOK_SHIM,
  pi: PI_EXTENSION, opencode: OPENCODE_PLUGIN, proxy: PROXY_BRIDGE_SHIM
};
