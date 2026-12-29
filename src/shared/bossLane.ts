// The Boss is two standing sessions (Lime, 2026-12-15): Pikachu (registry godId) decides, Pichu dispatches.
// Every mail aimed at the Boss is put in one lane here, by type, so routing never depends on a model.

import type { ContextLimits } from './autoCompact';

export type BossLane = 'decider' | 'dispatcher';

/** Pichu's registry id, display name and launch. The CLI compacts it at PICHU_COMPACT_AT. */
export const PICHU_ID = 'pichu';
/** Spawn-point name a theme map uses for Pichu's own work station (beside the boss desk). */
export const PICHU_SEAT_NAME = 'desk-pichu';
export const PICHU_NAME = 'Pichu';
export const PICHU_MODEL = 'claude-sonnet-5-6';
export const PICHU_ROLE = 'dispatcher (boss lane)';
export const PICHU_COMPACT_AT = 80_000;
/** Pikachu compacts after a decision only above this context: a compaction costs about 1M tokens. */
export const PIKACHU_COMPACT_FLOOR_TOKENS = 100_000;

/** What Camp code sends the Boss. A send site names its kind, and the kind fixes the lane. */
export const BOSS_MAIL_KIND_LANE = {
  'human-answer': 'decider',
  'ask-dismissed': 'decider',
  'merge-refused': 'decider',
  'merge-review-findings': 'decider',
  'held-after-sendbacks': 'decider',
  'send-back-cap': 'decider',
  'done-held': 'decider',
  'check-held': 'decider',
  'send-back-refused': 'decider',
  'gate-decline-cap': 'decider',
  'design-round-cap': 'decider',
  'reviewer-decision': 'decider',
  'verdicts-recorded': 'decider',
  'lime-approval': 'decider',
  'approval-hold': 'decider',
  'held-work': 'decider',
  'friction-digest': 'decider',
  'card-proposal': 'decider',
  'owed-question': 'decider',
  standup: 'dispatcher',
  'nudge-no-work': 'dispatcher',
  'not-starting-cards': 'dispatcher',
  'cannot-start-card': 'dispatcher',
  'net-higher-hold': 'dispatcher',
  'review-unavailable': 'dispatcher',
  'no-model-progress': 'dispatcher',
  'dropped-done': 'dispatcher',
  'worker-stuck': 'dispatcher',
  'camp-failure': 'dispatcher',
  'quota-refusal': 'dispatcher',
  'pool-stalled': 'dispatcher'
} as const satisfies Record<string, BossLane>;

export type BossMailKind = keyof typeof BOSS_MAIL_KIND_LANE;

export const isBossMailKind = (v: unknown): v is BossMailKind =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(BOSS_MAIL_KIND_LANE, v);

export interface BossMailFacts {
  from: string;
  subject: string;
  act: string;
  requires_reply?: boolean;
  needs_human?: boolean;
  /** Set only by Camp code (normalize drops it from an agent's outbox). */
  bossKind?: BossMailKind;
  /** The sender is a registry agent (a worker or a reviewer), not Camp code. */
  fromAgent?: boolean;
  /** Set by Camp routing (card 795): the harness already took this worker done over (see doneHandledByHarness). */
  handedOff?: boolean;
}

/** A classified lane, or 'handled': the harness took the mail over, so it wakes nobody (not Pichu either). */
export type BossRoute = BossLane | 'handled';

/** Camp mail with no kind that still needs a decision. Anything else unkinded is dispatcher work. */
const DECIDER_SUBJECTS: readonly RegExp[] = [
  /^HUMAN ANSWER/i,
  /^ASK (ME|DISMISSED)/i,
  /held after \d+ send-?backs/i,
  /blocking merge review finding/i,
  /AUTO-MERGE (REFUSED|HELD)/i,
  /^merge ask held/i,
  /merge (refused|failed)/i,
  /reviewer needs your decision/i,
  /needs Lime'?s approv/i,
  /\bruling\b/i,
  /^card proposal/i
];

/** Card 795: a worker's done the harness already took over (auto-blocked the card and handed it to a review or
 *  merge wait) needs no Boss wake. A done asking a decision, a partial one, or a card still doing stays Boss mail. */
export function doneHandledByHarness(msg: { act: string; needsBossDecision?: unknown; partial?: unknown; cardId?: string }, card: { status?: string; review?: unknown } | undefined, waits: number): boolean {
  if (msg.act !== 'done' || msg.needsBossDecision || msg.partial || !msg.cardId || !card) return false;
  const cause = (card.review as { cause?: unknown } | undefined)?.cause;
  return card.status !== 'done' && cause === 'done-auto-block' && waits > 0;
}

/** The lane one Boss-bound mail belongs in. Unknown mail goes to the dispatcher. */
export function classifyBossMail(m: BossMailFacts): BossRoute {
  if (m.from === PICHU_ID) return 'decider';
  if (m.handedOff && m.fromAgent && m.act === 'done' && !m.bossKind) return 'handled';
  if (m.bossKind) return BOSS_MAIL_KIND_LANE[m.bossKind];
  if (m.from === 'human' || m.needs_human === true || m.act === 'propose') return 'decider';
  if (m.fromAgent) return m.act === 'request' || m.act === 'query' || m.act === 'done' || m.requires_reply === true ? 'decider' : 'dispatcher';
  return DECIDER_SUBJECTS.some((re) => re.test(m.subject ?? '')) ? 'decider' : 'dispatcher';
}

/** Where Boss-bound mail lands: the dispatcher lane needs a Pichu on the roster, else Pikachu takes it. */
export function bossLaneTarget(lane: BossLane, godId: string, dispatcherId: string | null): string {
  return lane === 'dispatcher' && dispatcherId ? dispatcherId : godId;
}

/** Camp tools only the Decider holds: Lime's questions and answers, new cards, merges and floor-wide calls.
 *  Pichu's camp server lists the rest and refuses these (campMcpServer.ts, CAMP_ROLE=dispatcher). */
export const DECIDER_ONLY_CAMP_TOOLS: ReadonlySet<string> = new Set([
  'ask_lime', 'ask_human', 'answer_ask', 'create_card', 'merge', 'push_branch', 'restart_camp',
  'archive_agent', 'unarchive_agent', 'set_focus', 'run_credits_card', 'friction_handled',
  'save_opportunity'
]);

export const dispatcherMayCall = (tool: string): boolean => !DECIDER_ONLY_CAMP_TOOLS.has(tool);

export const DISPATCHER_TOOL_REFUSAL = (tool: string): string =>
  `${tool} belongs to Pikachu, the Decider. Escalate with send to "boss" (act "request"), naming the card and the call you need.`;

/** Card fields only the Decider sets: closes, verdicts, approvals and merge calls. */
export const DECIDER_ONLY_CARD_FIELDS: readonly string[] = [
  'supersededBy', 'approveAction', 'approvalRequired', 'reviewPassed', 'reviewVerdicts', 'merge',
  'writingLoadAccept', 'playerTextAnswer', 'netAllow', 'dirtyWorktreeResolution', 'triageResolved', 'videoEvidence', 'noVideoReason', 'humanQAAppend', 'owedQuestionSettled',
  'withdrawAsk'
];

/** Why Pichu may not make this card edit, or null when it may. Pichu assigns and patches; Pikachu creates, closes and rules. */
export function dispatcherEditRefusal(act: string, body: unknown): string | null {
  const escalate = 'Escalate to Pikachu with send to "boss" (act "request"), naming the card and the call you need.';
  if (act === 'task-create') return `only Pikachu, the Decider, creates cards. ${escalate}`;
  let b: unknown = body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { return null; } }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const o = b as Record<string, unknown>;
  if (o.status === 'done') return `only Pikachu, the Decider, closes cards. ${escalate}`;
  const field = DECIDER_ONLY_CARD_FIELDS.find((f) => Object.prototype.hasOwnProperty.call(o, f));
  return field ? `${field} is Pikachu's call, not the Dispatcher's. ${escalate}` : null;
}

/** Pikachu's compaction after a decision: when its turn ends with decision mail handled, nothing left
 *  unread and a context worth summarising. */
export function shouldCompactAfterDecision(input: {
  decisionsSinceCompact: number;
  inboxPending: number;
  contextTokens: number | undefined;
  canCompact: boolean;
  floor?: number;
}): boolean {
  if (input.decisionsSinceCompact <= 0 || input.inboxPending > 0 || !input.canCompact) return false;
  const t = input.contextTokens;
  return typeof t === 'number' && Number.isFinite(t) && t >= (input.floor ?? PIKACHU_COMPACT_FLOOR_TOKENS);
}

/** Process claim (test/process-claims.test.cjs): what dispatcherMayCall and dispatcherEditRefusal refuse. */
export const DISPATCHER_REFUSED_CLAIM = 'close a card, create a card, merge, or ask or answer Lime';

/** Pikachu's lane line, prepended to its Boss prompt. */
export const BOSS_DECIDER_LANE_TEXT = `LANES: you are Pikachu, the DECIDER. Pichu, the Dispatcher, takes the routine floor mail (the standup, nudges, stalls, holds, assignment and card patches) and escalates to you what needs a call. Your mail is decisions: merge refusals and findings, held cards, Lime's answers, rulings, card proposals and worker questions. Pichu must never record a ruling and cannot ${DISPATCHER_REFUSED_CLAIM}. Do not sweep the workers or redo Pichu's routine work; when a decision is made and your inbox is empty, Camp compacts you.`;

/** Pichu's standing instructions, in place of the Boss prompt. */
export const DISPATCHER_PROMPT_TEXT = `You are PICHU, the DISPATCHER of this hive: you keep the floor moving so Pikachu, the Boss, only spends turns on decisions. Your mail is the standup, nudge and stall notices, cards a worker cannot start, network and token holds, review-unavailable and no-progress notices, dropped dones and anything else routine. (1) AWARENESS: use the \`floor\` camp tool and your my-tasks.md (every open card on the floor). (2) ACT: assign and reprioritise with \`dispatch\` and \`patch_card\` (assignee, priority, dependsOn, needs, difficulty, notesAppend, brief, status todo/doing/blocked, rework {fixes, escalate} for a send-back); \`send\` informs; \`restart_agent\` or \`interrupt_agent\` a hung worker; run the standup's fixes. (3) ESCALATE: anything needing a call goes to Pikachu with send to "boss", act "request", a one-line subject and the facts it needs: a card to close or drop, a new card, a merge, a ruling, a question for Lime, a card held after send-backs. Never record a ruling. Camp will not let you ${DISPATCHER_REFUSED_CLAIM}. (4) Be brief: one routine notice is one or two tool calls and a one-line turn end. Never reply to inform or done.`;

/** The auto-compact window a launch gets: the configured one, else Pichu's small window, else the default. */
export function compactAtFor(agentId: string, configured: number | undefined, limits?: ContextLimits): number | undefined {
  return configured ?? (agentId === PICHU_ID ? limits?.pichu ?? PICHU_COMPACT_AT : undefined);
}
