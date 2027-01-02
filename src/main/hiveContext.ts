// HiveManager: worker context, roster, fleet snapshot and migrations.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { CardContextError, type CloneRefusal, type DiscardedFiles, type CloneRequest, type LiveHolder, type BranchRequest, type PriorAssignee, branchContains, branchHeldWaitEnds, cardBranch, cardCloneRequest, cardText, cardRows, cloneFolder, dirtyHash, ensureCardClone, factsForClaimant, gitRun, holderExemption, realRequest, movedTestsReady, otherBranchesLine, otherCardBranches, holderState, queuedRunsFor, realLoose, rescuedCardId } from './cardClone';
import { unmergedBranches } from './branchTakeover';
import { type CardResult, RESULT_LABELS, type ResultLabel, isCardResult, isResultLabel } from '../shared/resultsFeed';
import { HIVE_SCRATCH_NAME } from './strayFiles';
import { type KindLayer, agentNames, kindLayer, readContextManifest, skillNames } from './contextPack';
import { type NudgeCard, openCards } from './todoNudge';
import { putPickedFirst } from '../shared/dormantWake';
import { type StepsCard, currentStep } from '../shared/cardSteps';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { cardRepoEntry, claudeConfigDir } from './claudeConfigFence';
import { claudeCopyDir, prepareClaudeCopy } from './claudeCopy';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { removeTreeSync } from './removeTree';
import { createHash } from 'node:crypto';
import { ROUTE_PENDING } from '../shared/reviewWait';
import { hiveScratchRoot } from './workspacePaths';
import { lowDiskHold as holdFor, type LowDiskHold } from './lowDiskGuard';
import { homedir } from 'node:os';
import { isBacklogged } from '../shared/backlog';
import { backfillDailyReviewOrigins } from '../shared/cardOrigin';
import { isShutdownOrder } from './closingTime';
import { linkWorktreeDeps } from './worktreeDeps';
import { recordStart } from './readOnlyCheckouts';
import { isLegacyBlocked, migrateBlockedCards } from './autoUnblockDependents';
import { RESULTS_MIGRATION_FILE, STALE_WRAPUP_MAX_AGE_MS, readTailLines, stamp, type AgentMeta, type HiveMessage, type HiveTask, type WorkerContext } from './hiveTypes';
import { PRE_TOOL_ENGINE_TIMEOUT_SEC } from './studioHookLimits';
import { AGY_HOOK_SHIM, GROK_HOOK_SHIM, OPENCODE_PLUGIN, PI_EXTENSION } from './hiveDocs';
import type { HiveManager } from './hive';
import { joinNote } from './taskPatch';
import { computeWaitingOn } from '../shared/waitingOn';
import { clearDeadReviewerStamps, clearReviewerStampFor, settleDeadReview as deadReviewVerdict } from '../shared/reviewWait';
import { CLAIM_FIELDS, cardOwner, handedOffWait, poolReleasable, sharedClaimIds } from '../shared/settleHandoff';
import type { KillRecord, ProcRow } from './killLedger';
import { sessionFolders, sessionStarting } from './worktreeGuard';
import { folderOpen } from './folderUse';
import { jobsIn } from './jobRunner';
import { applyAnswer, gateHolders, parkHolders, type HolderRequest } from './cardPark';



/** One-time migration: convert every open card with stored status 'blocked' to 'todo'
 *  (or parkedFrom), deriving typed waits or adding `bossTriage` when unexplained.
 *  Backs up tasks.json first and reports counts before writing. Idempotent. */
export function migrateBlockedCardsToWaitingOn(this: HiveManager, nowIso = new Date().toISOString()): {
  migrated: string[];
  unexplained: Array<{ id: string; title?: string; reason?: string }>;
  backup?: string;
} {
  const root = this.root();
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!root || !ledger) return { migrated: [], unexplained: [] };
  const blockedIds = ledger.filter((t) => isLegacyBlocked(t) && typeof t.id === 'string').map((t) => t.id);
  if (!blockedIds.length) return { migrated: [], unexplained: [] };
  const next = migrateBlockedCards(ledger, nowIso) as Array<HiveTask & { bossTriage?: { reason?: string } }>;
  const unexplained = next
    .filter((t) => blockedIds.includes(t.id) && t.bossTriage !== undefined)
    .map((t) => ({ id: t.id, ...(typeof t.title === 'string' ? { title: t.title } : {}), ...(typeof t.bossTriage?.reason === 'string' ? { reason: t.bossTriage.reason } : {}) }));
  const backup = join(root, `tasks.json.bak-waiting-on-${nowIso.replace(/[:.]/g, '-')}`);
  copyFileSync(join(root, 'tasks.json'), backup);
  if (!this.writeTasks(next as HiveTask[])) return { migrated: [], unexplained: [], backup };
  this.appendLog({ kind: 'migrate-waiting-on', migrated: blockedIds, unexplained, backup });
  return { migrated: blockedIds, unexplained, backup };
}



/** Startup migration (card 2292): move any card that is both `doing` and `backloggedAt`
 *  out of `doing` to `todo` while keeping `backloggedAt` intact. Idempotent. */
export function migrateBackloggedDoingCards(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const migrated: string[] = [];
  const next = ledger.map((t) => {
    if (t && t.status === 'doing' && isBacklogged(t) && typeof t.id === 'string') {
      migrated.push(t.id);
      return { ...t, status: 'todo' as const };
    }
    return t;
  });
  if (!migrated.length) return [];
  if (!this.writeTasks(next)) return [];
  this.appendLog({ kind: 'migrate-backlogged-doing', migrated });
  return migrated;
}



/** Startup migration (card 2227 step 4): stamps the daily-review origin on the listed older cards that lack one
 *  (shared/cardOrigin.ts DAILY_REVIEW_BACKFILL). Idempotent: a stamped card is skipped next start. */
export function migrateDailyReviewOrigins(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const { next, stamped } = backfillDailyReviewOrigins(ledger);
  if (!stamped.length) return [];
  if (!this.writeTasks(next)) return [];
  this.appendLog({ kind: 'migrate-daily-review-origin', migrated: stamped });
  return stamped;
}



/** Startup migration (card 3390), run before sweepOrphanedVerifying and migrateBackloggedDoingCards: an older build
 *  left cards whose done waits on the Boss stored doing, or open without a handedOff stamp, or still holding their pool
 *  claim. Moves a doing one to todo, stamps each with handedOff {at: its prior updatedAt, by: its assignee}; the write
 *  (writeTasks settleHandoff rule e) releases the claim. Idempotent. */
export function migrateHandedOffDoingCards(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const shared = sharedClaimIds(ledger);
  const migrated: string[] = [];
  const next = ledger.map((t) => {
    if (!t || typeof t.id !== 'string' || t.status === 'done') return t;
    const waits = handedOffWait(t);
    const sharedClaim = typeof t.claimId === 'string' && shared.has(t.claimId);
    // Card 3523: a handed-off or parked card keeps no assignee (a small batch's shared claim stays until triage), unless
    // the pool could never claim it (settleHandoff rule e's same check).
    const release = (waits || !!t.workerWait) && !!t.assignee && !sharedClaim && poolReleasable(t);
    if (!waits && !release) return t;
    const doing = (waits || release) && t.status === 'doing';
    const claim = (waits || !!t.workerWait) && CLAIM_FIELDS.some((f) => t[f] !== undefined) && !sharedClaim;
    if (!doing && (t.handedOff || !waits) && !claim && !release) return t;
    migrated.push(t.id);
    const waitKinds = computeWaitingOn(t, ledger).map((w) => w.kind).join(', ') || 'the Boss';
    const notes: string[] = [];
    if (waits) notes.push(doing ? `3390: handed off, waits on ${waitKinds}` : t.handedOff ? (claim ? '3390: hand-off claim released' : '') : '3390: hand-off stamped');
    if (release) notes.push(`3523: hand-off released ${t.assignee}`);
    const note = notes.filter(Boolean).join('; ');
    const out: HiveTask = {
      ...t,
      ...(doing ? { status: 'todo' as const } : {}),
      ...(waits ? { handedOff: t.handedOff ?? { at: t.updatedAt || new Date().toISOString(), by: t.assignee || null } } : {}),
      ...(release ? { assignee: '', assignment: 'pool' as const, releasedBy: t.assignee } : {}),
      notes: joinNote((t as { notes?: unknown }).notes, note) ?? (t as { notes?: unknown }).notes
    } as HiveTask;
    if (claim) for (const f of CLAIM_FIELDS) delete (out as unknown as Record<string, unknown>)[f];
    return out;
  });
  if (!migrated.length) return [];
  if (!this.writeTasks(next)) return [];
  this.appendLog({ kind: 'migrate-handed-off-doing', migrated });
  return migrated;
}



/** Startup sweep (card 919): an older hand-off migration stamped review cards (kind review) as handed off and waiting on
 *  review, so the card waited on itself and its reviewer never woke. Clears the hand-off stamp and the review and
 *  verifying waits from every open review card. Idempotent. */
export function sweepReviewCardWaits(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const swept: string[] = [];
  const note = '919: review card cleared of a review wait on itself';
  const next = ledger.map((t) => {
    if (!t || typeof t.id !== 'string' || t.status === 'done' || (t as { kind?: unknown }).kind !== 'review') return t;
    if (!t.handedOff && !t.review && !t.verifying) return t;
    swept.push(t.id);
    return {
      ...t,
      handedOff: undefined,
      review: undefined,
      verifying: undefined,
      notes: joinNote((t as { notes?: unknown }).notes, note) ?? (t as { notes?: unknown }).notes
    } as HiveTask;
  });
  if (!swept.length) return [];
  if (!this.writeTasks(next)) return [];
  this.appendLog({ kind: 'sweep-review-card-waits', swept });
  return swept;
}

/** Startup sweep (card 3390): verifying is set and cleared only by Camp's own in-process merge gate, so a card that
 *  still carries it at startup lost its gate suite to the restart. Clears verifying and, when the card has no review,
 *  marks it ROUTE_PENDING (cause gate-lost) from verifying.since; rerouteBareReviews then routes it to its next actor. Keeps status,
 *  assignee and handedOff. No mail or wake. Idempotent. */
export function sweepOrphanedVerifying(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const swept: string[] = [];
  // Card 927: a done still in an outbox is re-queued by the router, so its card keeps no verifying and gets no gate-lost review.
  const queued = new Set<string>();
  const root = this.root();
  if (root) {
    try {
      for (const a of readdirSync(join(root, 'agents'))) {
        for (const f of this.pendingDoneFiles(a)) {
          try {
            const m = JSON.parse(readFileSync(f, 'utf8')) as { cardId?: unknown; subject?: unknown };
            const id = typeof m.cardId === 'string' ? m.cardId : typeof m.subject === 'string' ? m.subject.split(/\s+/)[0] : '';
            if (id) queued.add(id);
          } catch { /* unreadable file: not a queued done */ }
        }
      }
    } catch { /* no agents dir */ }
  }
  const requeued: string[] = [];
  const note = '3390: gate suite did not survive the Camp restart; review rerouted';
  const next = ledger.map((t) => {
    if (!t || typeof t.id !== 'string' || t.status === 'done' || !t.verifying) return t;
    if (queued.has(t.id)) {
      requeued.push(t.id);
      return { ...t, verifying: undefined } as HiveTask;
    }
    swept.push(t.id);
    return {
      ...t,
      verifying: undefined,
      // Card 858: no bare review; the startup sweep (rerouteBareReviews) routes the lost gate to its next actor.
      ...(t.review ? {} : { review: { requestedAt: t.verifying.since || new Date().toISOString(), by: ROUTE_PENDING, cause: 'gate-lost', reason: 'the gate suite did not survive a Camp restart' } }),
      notes: joinNote((t as { notes?: unknown }).notes, note) ?? (t as { notes?: unknown }).notes
    } as HiveTask;
  });
  if (!swept.length && !requeued.length) return [];
  if (!this.writeTasks(next)) return [];
  if (requeued.length) this.appendLog({ kind: 'verifying-requeued', requeued });
  if (swept.length) this.appendLog({ kind: 'verifying-orphaned', swept });
  return swept;
}

/** Card 927: done files waiting in an agent's outbox, oldest mtime first (the router's queue order). */
export function pendingDoneFiles(this: HiveManager, agentId: string): string[] {
  const root = this.root();
  if (!root) return [];
  const dir = join(root, 'agents', agentId, 'outbox');
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: { p: string; t: number }[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const p = join(dir, n);
    try {
      const m = JSON.parse(readFileSync(p, 'utf8')) as { act?: unknown };
      if (m.act === 'done') out.push({ p, t: statSync(p).mtimeMs });
    } catch { /* skip */ }
  }
  return out.sort((a, b) => a.t - b.t).map((x) => x.p);
}



/** Startup sweep (card 869): drops every reviewer stamp whose review card is missing or closed. Idempotent. */
export function clearDeadReviewStamps(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const settled = ledger.filter((t) => deadReviewVerdict(ledger, String(t?.id)).action !== 'none').map((t) => t.id);
  for (const id of settled) this.settleDeadReview(id, 'startup');
  const after = (settled.length ? this.readLedger() as HiveTask[] | null : ledger) ?? ledger;
  const { ledger: next, cleared } = clearDeadReviewerStamps(after);
  if (!cleared.length || !this.writeTasks(next)) return [];
  this.appendLog({ kind: 'review-stamp-cleared', cleared, via: 'startup' });
  return cleared;
}

/** Card 453: a reviewer-stage record whose review card is gone or closed applies its stored verdict or is cleared and the
 *  review reissued for the stored done. Called when a review card closes and from the startup sweep. */
export function settleDeadReview(this: HiveManager, cardId: string, via: string, closing?: string): string {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (closing && (this.verdictInFlight === cardId || ledger?.find((t) => t.id === cardId)?.review?.reviewCard !== closing)) return 'none';
  let verdict: ReturnType<typeof deadReviewVerdict> = ledger ? deadReviewVerdict(ledger, cardId) : { action: 'none' };
  const card = ledger?.find((t) => t.id === cardId);
  // A verdict is for the head it names: a branch that moved on since (a newer done) is reviewed again, not judged by it.
  if (card && (verdict.action === 'accept' || verdict.action === 'send_back') && typeof this.reviewMergeInfo === 'function') {
    const tipHead = this.reviewMergeInfo(card, card.review?.done).head;
    if (tipHead && tipHead !== (card.reviewReport as { head?: unknown } | undefined)?.head) verdict = { action: 'reissue' };
  }
  if (!ledger || !card || verdict.action === 'none') return 'none';
  // No live reviewer: nothing to reissue to. The review wait sweep (routeReviewWait) parks the card until one returns.
  if (verdict.action === 'reissue' && !this.reviewerId(card.project)) return 'none';
  this.appendLog({ kind: 'review-dead-settled', id: cardId, action: verdict.action, reviewCard: card.review?.reviewCard ?? null, via });
  if (verdict.action === 'accept') {
    this.reapplyStoredAccept(card);
    // Applied once: the dead card is no longer named, so the next sweep finds nothing owed.
    const now = this.readLedger() as HiveTask[] | null;
    const after = now?.find((t) => t.id === cardId);
    if (now && after?.review?.reviewCard === card.review?.reviewCard) this.writeTasks(now.map((t) => (t.id === cardId ? { ...t, review: { ...t.review!, reviewCard: undefined } } : t)));
    return 'accept';
  }
  if (verdict.action === 'send_back') {
    const r = verdict.report as unknown as Parameters<HiveManager['reviewSendBack']>[1] & { by?: string; head?: string };
    this.reviewSendBack(card, r, typeof r.by === 'string' ? r.by : card.review!.by!, r.head);
    return 'send_back';
  }
  const review = card.review!;
  const stripped = clearReviewerStampFor(ledger.map((t) => (t.id === cardId ? { ...t, reviewReport: undefined, reviewPassed: undefined } : t)) as HiveTask[], cardId, review.reviewCard ?? '');
  const cleared = stripped.map((t) => (t.id === cardId ? { ...t, reviewReport: card.reviewReport } : t)) as HiveTask[];
  if (!this.writeTasks(cleared)) return 'none';
  // The branch tip wins over the stale record head (the worker may have sent a newer done); the record head is the fallback.
  const tip = typeof this.reviewMergeInfo === 'function' ? this.reviewMergeInfo(card, review.done) : undefined;
  this.openReviewCard(cardId, { ...(tip ?? {}), ...(tip?.head ?? review.head ? { head: tip?.head ?? review.head } : {}), ...(review.done ? { done: review.done } : {}) });
  return 'reissue';
}

/** Startup sweep: an unassigned, unclaimed pool card with a Boss hold (review with no reviewer) is waiting on nothing:
 *  clear the hold so the card leaves Review. Idempotent. */
export function clearStaleReviewHolds(this: HiveManager): string[] {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return [];
  const cleared: string[] = [];
  const next = ledger.map((t) => {
    if (!t || t.status === 'done' || typeof t.id !== 'string' || !t.review || t.review.by) return t;
    // Card 3523: a hand-off released the assignee but kept its author: that hold is live, not stale.
    if (t.assignment !== 'pool' || cardOwner(t) || t.claimId) return t;
    cleared.push(t.id);
    return { ...t, review: undefined };
  });
  if (!cleared.length || !this.writeTasks(next)) return [];
  this.appendLog({ kind: 'stale-review-hold-cleared', cleared });
  return cleared;
}



/** Stamps seenAt on every result Lime has not seen yet; returns how many. */
export function markResultsSeen(this: HiveManager, now: string = new Date().toISOString()): number {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return 0;
  let count = 0;
  const next = ledger.map((t) => {
    const results = t.results;
    if (!Array.isArray(results) || !results.some((r) => isCardResult(r) && !r.seenAt)) return t;
    return { ...t, results: results.map((r) => (isCardResult(r) && !r.seenAt ? (count++, { ...r, seenAt: now }) : r)) };
  });
  if (!count) return 0;
  return this.writeTasks(next) ? count : 0;
}



/** One-time move of notices out of ASK ME. The boss names them in
 *  results-migration.json {"cards":[{"id","label":"answer|check"}]}; each listed
 *  card's open ask becomes a result. Nothing is guessed from wording. Backs up
 *  tasks.json first and consumes the list so it cannot move a later decision. */
export function moveNoticesToResults(this: HiveManager): { moved: string[]; skipped: string[]; backup?: string; error?: string } {
  const root = this.root();
  const listPath = root ? join(root, RESULTS_MIGRATION_FILE) : '';
  if (!root || !existsSync(listPath)) return { moved: [], skipped: [] };
  let entries: { id: string; label: ResultLabel }[];
  try {
    const raw = JSON.parse(readFileSync(listPath, 'utf8')) as { cards?: unknown };
    if (!Array.isArray(raw.cards)) return { moved: [], skipped: [], error: `${RESULTS_MIGRATION_FILE} must be {"cards":[{"id","label"}]}` };
    const bad = raw.cards.find((c) => !c || typeof (c as { id?: unknown }).id !== 'string' || !isResultLabel((c as { label?: unknown }).label));
    if (bad !== undefined) return { moved: [], skipped: [], error: `every ${RESULTS_MIGRATION_FILE} entry needs an id and a label (${RESULT_LABELS.join(' or ')}): ${JSON.stringify(bad)}` };
    entries = raw.cards as { id: string; label: ResultLabel }[];
  } catch (e) {
    return { moved: [], skipped: [], error: `${RESULTS_MIGRATION_FILE} unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return { moved: [], skipped: entries.map((e) => e.id), error: 'tasks.json unreadable' };
  const now = new Date().toISOString();
  const labels = new Map(entries.map((e) => [e.id, e.label]));
  const moved: string[] = [];
  const next = ledger.map((t): HiveTask => {
    const label = labels.get(String(t?.id ?? ''));
    const qa = Array.isArray(t?.humanQA) ? t.humanQA : [];
    const open = label ? qa.filter((e) => e && typeof e.q === 'string' && !e.a && !e.dismissedAt) : [];
    if (!label || !open.length) return t;
    moved.push(String(t.id));
    const prior = Array.isArray(t.results) ? t.results : [];
    const added: CardResult[] = open.map((e) => ({ text: e.q, label, at: typeof e.askedAt === 'string' ? e.askedAt : now }));
    return {
      ...t,
      humanQA: qa.map((e) => (open.includes(e) ? { ...e, dismissedAt: now, movedToResultsAt: now } : e)),
      results: [...prior, ...added]
    };
  });
  const order = entries.map((e) => e.id);
  moved.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const skipped = order.filter((id) => !moved.includes(id));
  let backup: string | undefined;
  if (moved.length) {
    backup = join(root, `tasks.json.bak-results-${now.replace(/[:.]/g, '-')}`);
    copyFileSync(join(root, 'tasks.json'), backup);
    if (!this.writeTasks(next)) return { moved: [], skipped: order, backup, error: 'tasks.json write failed' };
  }
  renameSync(listPath, join(root, `${RESULTS_MIGRATION_FILE}.done-${now.replace(/[:.]/g, '-')}`));
  this.appendLog({ kind: 'move-notices-to-results', moved, skipped, backup: backup ?? null });
  return { moved, skipped, ...(backup ? { backup } : {}) };
}



/** Delete only the named card from the latest on-disk ledger. */
export function deleteTask(this: HiveManager, id: string): boolean {
  const ledger = this.tasks() as { tasks?: HiveTask[] };
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  const gone = tasks.find((task) => task?.id === id);
  let next = tasks.filter((task) => task?.id !== id);
  if (next.length === tasks.length) return false;
  const parentId = gone?.reviewOf?.card;
  // Card 453b: a parked (blocked) source holding a done keeps it (a blocked source with no held done was never handed off). Settle its record on the ledger without the deleted card:
  // reissued to a seated reviewer, or left to routeReviewWait when none is seated. The stamp is cleared only if that leaves it.
  if (parentId && next.some((t) => t?.id === parentId && t.status === 'blocked' && t.review?.done)) {
    if (!this.writeTasks(next)) return false;
    if (this.settleDeadReview(parentId, 'delete') !== 'none') return true;
    next = (this.readLedger() as HiveTask[] | null) ?? next;
  }
  // Card 869: a deleted review card leaves no reviewer stamp behind on its parent.
  if (parentId) next = clearReviewerStampFor(next, parentId, id);
  return this.writeTasks(next);
}


export function memory(this: HiveManager, id: string): string {
  const p = join(this.agentDir(id), 'memory.md');
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
}


export function inbox(this: HiveManager, id: string): HiveMessage[] {
  this.expireAgentShutdownOrders(id);
  return this.listMessages(join(this.agentDir(id), 'inbox'));
}



/**
 * Auto-file stale unread wrap-up orders for an agent to inbox/.done/.
 * Emits an `inbox-auto-filed` log event if any files were moved.
 */
export function expireAgentShutdownOrders(this: HiveManager, agentId: string, forceAll = false): string[] {
  const root = this.root();
  if (!root) return [];
  const inboxDir = join(root, 'agents', agentId, 'inbox');
  if (!this.store.exists(inboxDir)) return [];
  const doneDir = join(inboxDir, '.done');

  let files: string[];
  try {
    files = this.store.readdir(inboxDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }

  const filed: string[] = [];
  const now = Date.now();
  const isClosing = this.isClosingActive();
  const sessionStart = this.getClosingSessionStartedAt();
  const sessionGen = this.getClosingGeneration();

  for (const f of files) {
    const p = join(inboxDir, f);
    const msg = this.readMessageFile(p);
    if (!msg) continue;
    if (!isShutdownOrder(msg)) continue;

    let isStale = forceAll;
    if (!isStale) {
      if (!isClosing) {
        isStale = true;
      } else {
        const created = typeof msg.created_at === 'string' ? Date.parse(msg.created_at) : NaN;
        if (isNaN(created) || (now - created) >= STALE_WRAPUP_MAX_AGE_MS) {
          isStale = true;
        } else if (msg.closingGeneration !== undefined && msg.closingGeneration !== null) {
          if (msg.closingGeneration !== sessionGen) isStale = true;
        } else if (sessionStart > 0 && created < sessionStart) {
          isStale = true;
        }
      }
    }

    if (isStale) {
      try {
        if (!this.store.exists(doneDir)) this.store.mkdirp(doneDir);
        this.store.rename(p, join(doneDir, f));
        filed.push(f);
      } catch (e) {
        console.warn(`[hive] failed to auto-file stale wrap-up ${f}:`, e);
      }
    }
  }

  if (filed.length > 0) {
    this.appendLog({ kind: 'inbox-auto-filed', agentId, files: filed });
  }

  return filed;
}



export function sweepAllInboxesStaleWrapup(this: HiveManager): string[] {
  const root = this.root();
  if (!root) return [];
  const agentsDir = join(root, 'agents');
  if (!this.store.exists(agentsDir)) return [];
  const filed: string[] = [];
  try {
    const agentIds = this.store.readdir(agentsDir).filter((id) => !id.startsWith('.') && this.store.exists(join(agentsDir, id, 'inbox')));
    for (const id of agentIds) {
      filed.push(...this.expireAgentShutdownOrders(id));
    }
  } catch (e) {
    console.warn('[hive] sweepAllInboxesStaleWrapup failed:', e);
  }
  return filed;
}


/** Read an agent's OUTBOX (messages it has authored/sent). Symmetric with
 *  inbox(); the router drains live outbox files into recipients' inboxes and
 *  archives the original under outbox/.sent, so a sent message survives there. */
export function outbox(this: HiveManager, id: string): HiveMessage[] {
  return this.listMessages(join(this.agentDir(id), 'outbox'));
}



/** Count undrained inbox messages for an agent (cheap — for the fleet snapshot). */
export function inboxBacklog(this: HiveManager, id: string): number {
  const dir = join(this.agentDir(id), 'inbox');
  if (!this.store.exists(dir)) return 0;
  try { return this.store.readdir(dir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
}



/** Card 2396: seconds the oldest undrained inbox message has waited (by file mtime), or undefined with none. */
export function inboxOldestSecAgo(this: HiveManager, id: string, now = Date.now()): number | undefined {
  const dir = join(this.agentDir(id), 'inbox');
  let oldest = Infinity;
  try {
    for (const f of this.store.readdir(dir)) {
      if (!f.endsWith('.json')) continue;
      try { oldest = Math.min(oldest, (this.store.stat(join(dir, f)) ?? { mtimeMs: Infinity }).mtimeMs); } catch { /* drained meanwhile */ }
    }
  } catch { return undefined; }
  return Number.isFinite(oldest) ? Math.max(0, Math.round((now - oldest) / 1000)) : undefined;
}


/** Install the Antigravity (`agy`) lifecycle-hook bridge: write the normalizer
 *  shim and merge a `munder-hive` hook group into agy's global hooks.json so a
 *  Gemini worker reports PreToolUse/PostToolUse/Stop/PreInvocation/PostInvocation
 *  to this HookServer (live status + guarded idle delivery), reusing the Claude pipeline.
 *
 *  Two agy-isms handled: (1) antigravity-cli#49 — agy LOADS hooks from
 *  `~/.gemini/antigravity-cli/hooks.json` but TRIGGERS from `~/.gemini/config/
 *  hooks.json`, so we write BOTH; (2) on Windows commands go to cmd.exe and
 *  agy mangles embedded quotes, so that platform retains the legacy form.
 *  Runtime-scoped by AGENT_ID (the shim no-ops for non-hive agy sessions), so
 *  this global config never disturbs the user's own `agy` usage. Best-effort,
 *  idempotent (only our own group is overwritten). */
export function installAgyHooks(this: HiveManager): void {
  const root = this.root();
  const home = this.userConfigHome;
  if (!root || !home) return;
  const shim = join(root, 'bin', 'agy-hook.cjs');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(shim, AGY_HOOK_SHIM, 'utf8');
  // Bundled node, not bare `node` — agy's hooks run with a stripped PATH too.
  const command = (event: string) => process.platform === 'win32'
    ? this.nodeRunUnquoted(shim, event)
    : this.nodeRun(shim, event);
  // agy's PreInvocation/PostInvocation/Stop take handlers flat, not in Claude's
  // `{ hooks: [...] }` group; agy 1.2 rejects the whole file otherwise
  // ("command hook must specify 'command'") and no hook fires at all. `timeout` is in
  // seconds (default 30); only PreToolUse sets it, to outlast the shim's own limit.
  const handler = (event: string) => ({ type: 'command', command: command(event) });
  const tool = (event: string, limit = {}) => ({ matcher: '*', hooks: [{ ...handler(event), ...limit }] });
  const plain = handler;
  const group = {
    PreToolUse: [tool('PreToolUse', { timeout: PRE_TOOL_ENGINE_TIMEOUT_SEC })],
    PostToolUse: [tool('PostToolUse')],
    PreInvocation: [plain('PreInvocation')],
    PostInvocation: [plain('PostInvocation')],
    Stop: [plain('Stop')]
  };
  const gem = join(home, '.gemini');
  for (const p of [join(gem, 'config', 'hooks.json'), join(gem, 'antigravity-cli', 'hooks.json')]) {
    try {
      mkdirSync(dirname(p), { recursive: true });
      let existing: Record<string, unknown> = {};
      if (existsSync(p)) {
        try { existing = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { existing = {}; }
      }
      existing['munder-hive'] = group;
      writeFileSync(p, JSON.stringify(existing, null, 2), 'utf8');
    } catch { /* best-effort per file */ }
  }
}



/** Prepare a resident worker's next card clone/branch without spawning a new PTY. */
export async function prepareResidentCard(this: HiveManager, agentId: string): Promise<{ ok: true; cwd: string; branch?: string; branchNote?: string } | { ok: false; error: string }> {
  const root = this.root();
  const meta = this.registry().agents[agentId];
  if (!root || !meta || meta.isGod || meta.isAssistant) {
    return { ok: false, error: 'agent or hive unavailable' };
  }
  try {
    const work = await this.workerContext(meta, root, false);
    const branchNote = [otherBranchesLine(work.otherBranches), work.copyNote].filter(Boolean).join('\n');
    return { ok: true, cwd: work.cwd, ...(work.branch ? { branch: work.branch } : {}), ...(branchNote ? { branchNote } : {}) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}



/** The worker's start folder and kind layer. Throws CardContextError when its card's project
 *  has no projects.json entry, so the spawn fails instead of starting in the home folder. */
export function workerContext(this: HiveManager, meta: AgentMeta, root: string, withLayer: boolean, named?: string): Promise<WorkerContext> {
  // The card the start prompt names (a pick or a mail) is the one whose folder the session needs.
  const cards = putPickedFirst(this.offerCards(meta.id, openCards(meta.id, this.ledgerTasks() as NudgeCard[])).cards, named) as Array<NudgeCard & StepsCard & Record<string, unknown>>;
  if (cards.length < 2) return this.workerContextFor(meta, root, withLayer, cards[0]); // no fallback to try: add no async hop
  return this.workerContextFallback(meta, root, withLayer, cards);
}



/** The agent no longer holds this card as work to do: it was moved, closed, or set aside. */
export function cardLeft(this: HiveManager, agentId: string, cardId: string): boolean {
  return !this.ledgerTasks().some((t) => t.id === cardId && t.assignee === agentId && (t.status === 'todo' || t.status === 'doing'));
}



/** The card this session started on has left the agent, and the one it holds now starts in another folder:
 *  nothing run from this session can finish it. */
export function sessionStranded(this: HiveManager, agentId: string, cwd: string): boolean {
  const started = this.sessionCardIds.get(agentId);
  const root = this.root();
  if (!started || !root || !this.cardLeft(agentId, started)) return false;
  const next = this.offerCards(agentId, openCards(agentId, this.ledgerTasks() as NudgeCard[])).cards[0] as (NudgeCard & Record<string, unknown>) | undefined;
  const project = typeof next?.project === 'string' ? next.project.trim() : '';
  const r = next && project ? cardRepoEntry(root, project, next.fence) : undefined;
  // A card whose project cannot be read has no folder to compare, and its start would be refused: keep the session.
  if (!next || !r?.ok) return false;
  const own = join(hiveScratchRoot(), agentId);
  return realLoose(r.claudeCopy ? claudeCopyDir(agentId, String(next.id)) : r.entry.repo ? join(own, cloneFolder(r.entry.repo, String(next.id))) : own) !== realLoose(cwd);
}



export async function workerContextFallback(this: HiveManager, meta: AgentMeta, root: string, withLayer: boolean, cards: Array<NudgeCard & StepsCard & Record<string, unknown>>): Promise<WorkerContext> {
  // A card that cannot start here (refusal already mailed once) must not leave the agent with no session:
  // the next startable card takes the spawn. Only when every card is refused does the spawn fail.
  for (let i = 0; i < cards.length; i++) {
    try {
      const ctx = await this.workerContextFor(meta, root, withLayer, cards[i]);
      if (i > 0) this.cloneHolds.delete(meta.id);
      return ctx;
    } catch (e) {
      if (!(e instanceof CardContextError) || i === cards.length - 1) throw e;
    }
  }
  return this.workerContextFor(meta, root, withLayer, undefined);
}



/** The card's priorBranches with commits none of `holders` has; the others leave the card. */
async function settlePriorBranches(hive: HiveManager, id: string, repo: string, holders: readonly string[]): Promise<string[]> {
  const listed = (): string[] => (hive.cardRecord(id) as HiveTask | null)?.priorBranches ?? [];
  const checked = listed();
  if (!checked.length) return [];
  const unmerged = await unmergedBranches(repo, checked, holders);
  const settled = checked.filter((b) => !unmerged.includes(b));
  if (settled.length) {
    // Read again: the card can change hands while git runs, which adds names.
    const left = listed().filter((b) => !settled.includes(b));
    hive.patchTask(id, { priorBranches: left.length ? left : undefined });
  }
  return unmerged;
}

/** What a read-only review's checkouts hold as its session starts, kept on the card for finish_card. A failure is
 *  logged and the spawn goes on: finish_card refuses a card with no record. */
export async function recordHotFileStart(this: HiveManager, id: string, repo: string, cwd: string, agentId: string): Promise<void> {
  const hotFile = (): HiveTask['hotFile'] => ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === id)?.hotFile;
  try {
    const start = await recordStart(repo, cwd, id, hotFile()?.start);
    // Read again: the card may have changed while git ran.
    const now = hotFile();
    if (start && now && !this.patchTask(id, { hotFile: { ...now, start } })) throw new Error('the card refused the patch');
    if (!start && !now?.start) throw new Error('no checkout could be read');
  } catch (e) {
    this.appendLog({ kind: 'hot-file-start-unrecorded', agentId, card: id, error: String(e) });
  }
}

type StartCard = (NudgeCard & StepsCard & Record<string, unknown>) | undefined;

/** The start folder for one card. Counted while it runs, so the release sweep touches no folder beside it. */
export async function workerContextFor(this: HiveManager, meta: AgentMeta, root: string, withLayer: boolean, card: StartCard): Promise<WorkerContext> {
  this.startsPreparing++;
  try { return await prepareContext.call(this, meta, root, withLayer, card); } finally { this.startsPreparing--; }
}

async function prepareContext(this: HiveManager, meta: AgentMeta, root: string, withLayer: boolean, card: StartCard): Promise<WorkerContext> {
  const own = join(hiveScratchRoot(), meta.id);
  let cwd = own;
  let preparedBranch: string | undefined;
  let prior: PriorAssignee | undefined;
  let otherBranches: string[] = [];
  let copyNote: string | undefined;
  if (card) {
    const id = String(card.id ?? '');
    // Worktree setup can yield before the worker sends its doing patch.
    // Remember that a launch began so an interrupted start stays with its owner.
    if (card.assignment === 'pool' && card.claimId && !card.claimStartedAt &&
        !this.patchTask(id, { claimStartedAt: new Date().toISOString() })) {
      throw new CardContextError(`Cannot start ${meta.name} on card ${id}: its pool launch could not be recorded.`);
    }
    let repo = '';
    // The agent cannot start until the cause is dealt with, so every refusal is mailed (once).
    const refuse = async (error: string, dirty?: CloneRefusal['dirty'], hold?: boolean, busy?: CloneRefusal['busyHolder'], low?: CloneRefusal['lowDisk']): Promise<never> => {
      const why = error.replace(/\.$/, '');
      if (low) {
        // Lime's one alert covers this, so it mails nobody; liftLowDiskWaits ends it.
        const had = asTask(this.cardRecord(id))?.lowDiskWait;
        if (had?.holder !== meta.id || had.repo !== repo) this.patchTask(id, { lowDiskWait: { repo, holder: meta.id, ...low, since: new Date().toISOString() } });
        this.lastCloneRefusal.set(meta.id, { card: id, error: why, kind: 'low-disk', at: new Date().toISOString() });
        this.appendLog({ kind: 'card-clone-low-disk', agentId: meta.id, card: id, ...low });
        throw new CardContextError(`Cannot start ${meta.name} on card ${id}: ${why}.`);
      }
      if (hold) this.cloneHolds.set(meta.id, id);
      // A dirty prior-holder worktree is a typed wait on the card, so the pool skips it until something changes.
      // A recorded wait on this agent's own files blocks nothing (shared/waitingOn.ts), so another holder's replaces it.
      // A failed park or discard asks its own question; writing a question drops any answer to an earlier one.
      const asked = asTask(this.cardRecord(id))?.dirtyWorktreeWait;
      if (dirty?.holder && (!asked || dirty.parkFailed || (asked.holder === meta.id && dirty.holder !== meta.id))) {
        this.patchTask(id, { dirtyWorktreeResolution: undefined, dirtyWorktreeWait: { holder: dirty.holder, path: dirty.path, branch: dirty.branch ?? '', ...(dirty.head ? { head: dirty.head } : {}), hash: await dirtyHash(dirty.path), count: dirty.count, deadHolder: dirty.deadHolder === true, ...(dirty.parkFailed ? { parkFailed: true } : {}), ...(dirty.own ? { own: true } : {}), since: new Date().toISOString() } });
      }
      if (busy && asTask(this.cardRecord(id))?.branchHeldWait?.path !== busy.path) this.patchTask(id, { branchHeldWait: { ...busy, since: new Date().toISOString() } });
      this.lastCloneRefusal.set(meta.id, { card: id, error: why, kind: dirty ? 'dirty' : busy ? 'live' : 'held', at: new Date().toISOString() });
      this.appendLog({ kind: 'card-clone-failed', agentId: meta.id, card: id, error: why });
      const sig = dirty ? `${dirty.path}|${dirty.count}|${why}` : why;
      const key = `${meta.id}|${id}`;
      if (this.spawnRefusalSeen.get(key) !== sig) {
        this.spawnRefusalSeen.set(key, sig);
        if (dirty?.deadHolder || dirty?.parkFailed) {
          const fileList = dirty.files?.length ? `\nDirty files:\n${dirty.files.map((f) => `  ${f}`).join('\n')}` : '';
          this.send({
            to: 'god', act: 'inform', card: id, bossKind: 'cannot-start-card',
            subject: `${meta.name} cannot start card ${id}: ${dirty.parkFailed ? '' : 'dead holder left '}uncommitted work in ${dirty.path}`,
            body: `${why}. ${dirty.path} holds ${dirty.count} uncommitted files.${fileList}\n${dirty.noKeep
              ? `Resolve it with patch_card id=${id} dirtyWorktreeResolution="discard" (a copy is saved, then the files are cleared), or move them out of ${dirty.path}, so ${meta.name} can start.`
              : `Resolve it with patch_card id=${id} dirtyWorktreeResolution="keep" (leave the files) or "discard" (a copy is saved, then only the uncommitted files are cleared), so ${meta.name} can start.`}`
          });
        } else {
          this.send(dirty
          ? { to: 'god', act: 'inform', bossKind: 'cannot-start-card', subject: `${meta.name} cannot start card ${id}: uncommitted work in ${dirty.path}`, body: `${why}. ${dirty.path} holds ${dirty.count} uncommitted files; ${dirty.keep ? `commit or clear them, or record patch_card id=${id} dirtyWorktreeResolution="keep" to start ${meta.name} without them ("discard" saves a copy and clears them).` : 'commit or clear them, then the spawn can go ahead.'}` }
          : { to: 'god', act: 'inform', bossKind: 'cannot-start-card', subject: `${meta.name} cannot start card ${id}`, body: `${why}.${hold ? ` A retry cannot fix this, so automatic wakes wait; once it is fixed, wake ${meta.name}.` : ''}` });
        }
      }
      throw new CardContextError(`Cannot start ${meta.name} on card ${id}: ${why}.`);
    };
    const project = typeof card.project === 'string' ? card.project.trim() : '';
    if (!project) return await refuse('it has no project, so projects.json has no entry for it');
    const r = cardRepoEntry(root, project, card.fence);
    if (!r.ok) return await refuse(r.error);
    if (r.claudeCopy) {
      try { ({ cwd, note: copyNote } = await prepareClaudeCopy(this, meta.id, id, r.claudeCopy)); } catch (e) { return await refuse(e instanceof Error ? e.message : String(e)); }
      this.spawnRefusalSeen.delete(`${meta.id}|${id}`);
      this.cloneHolds.delete(meta.id);
      this.lastCloneRefusal.delete(meta.id);
    } else if (r.entry.repo) {
      repo = r.entry.repo;
      // A sweep already in a folder ends its git call there and then leaves the rest to this start.
      await this.branchReleaseSweep?.catch(() => undefined);
      const ready = (card.testsReady && typeof card.testsReady === 'object' ? card.testsReady : {}) as { branch?: unknown };
      const text = cardText(card);
      const scratchRoots = cardScratchRoots();
      const testsBranch = typeof ready.branch === 'string' ? ready.branch : undefined;
      const holders: HolderRequest = realRequest({
        testsBranch, repo: r.entry.repo, base: r.entry.base, cardId: id, own, dir: join(own, cloneFolder(r.entry.repo, id)), branch: '', scratchRoots,
        ...this.holderFacts(),
        kept: (card.dirtyWorktreeKept as HiveTask['dirtyWorktreeKept']) ?? [],
        procs: this.procs,
        onLock: ({ action, ...lock }) => this.appendLog({ kind: `worktree-lock-${action}`, agentId: meta.id, card: id, ...lock })
      });
      // The answer goes first, so parking never commits files the Boss said to keep out or to discard.
      const answer = card.dirtyWorktreeResolution === 'keep' || card.dirtyWorktreeResolution === 'discard' ? card.dirtyWorktreeResolution : undefined;
      const asked = card.dirtyWorktreeWait as HiveTask['dirtyWorktreeWait'];
      const noteDiscard = ({ holder, path, ref, count, blockers }: DiscardedFiles): void => {
        this.appendLog({ kind: 'card-clone-discarded', agentId: meta.id, card: id, holder, path, ref, files: count });
        this.appendCardNote(id, blockers
          ? `Cleared to switch ${path} to the card's branch, which tracks the same paths: ${blockers.join(', ')}. A copy is saved: git cat-file --filters ${ref}:<file>`
          : `Recorded discard: ${count} uncommitted files in ${path} were cleared. A copy is saved: git stash apply ${ref}`);
      };
      if (answer && asked) {
        const got = await applyAnswer(holders, asked, answer);
        if ('error' in got) {
          if (got.dirty) this.spawnRefusalSeen.delete(`${meta.id}|${id}`);
          return await refuse(got.error, got.dirty, false, got.busyHolder);
        }
        if (got.kept) holders.kept = [...holders.kept!.filter((k) => k.path !== got.kept!.path), got.kept];
        this.patchTask(id, { dirtyWorktreeWait: undefined, dirtyWorktreeResolution: undefined, ...(got.kept ? { dirtyWorktreeKept: holders.kept } : {}) });
        if (got.discarded) noteDiscard(got.discarded);
      }
      // Before the pick, which reads the branch tips these commits move.
      const pool = card.assignment === 'pool';
      const { parked, failed } = pool ? await parkHolders(holders) : { parked: [], failed: new Map<string, string>() };
      for (const p of parked) {
        this.appendLog({ kind: 'card-clone-parked', agentId: meta.id, card: id, holder: p.holder, branch: p.branch, sha: p.sha, files: p.count });
        this.appendCardNote(id, `${p.holder}'s ${p.count} uncommitted files were committed on ${p.branch} as ${p.sha.slice(0, 7)}.`);
      }
      const noteSaved = (paths: readonly string[]): void => {
        for (const path of paths) {
          if (!String(asTask(this.cardRecord(id))?.notes ?? '').includes(path)) this.appendCardNote(id, `Uncommitted files left untouched in ${path}; this start did not wait for them.`);
        }
      };
      const wanted: BranchRequest = {
        repo: r.entry.repo, agentName: meta.name, cardId: id, base: r.entry.base,
        testsBranch, text, own, scratchRoots
      };
      let branch: string;
      try {
        branch = await cardBranch(wanted);
      } catch (e) {
        if (e instanceof CardContextError) return await refuse(e.message);
        throw e;
      }
      // After the pick: which holders may be passed over depends on the branch the card starts on.
      const gate = await gateHolders({ ...holders, branch }, pool, failed);
      noteSaved(gate.saved);
      if (gate.refusal) return await refuse(gate.refusal.error, gate.refusal.dirty, false, gate.refusal.busyHolder);
      const clone = await ensureCardClone(cardCloneRequest({
        hiveRoot: this.root()!, repo: r.entry.repo, base: r.entry.base, own, dir: holders.dir, branch, cardId: id,
        scratchRoots,
        ...this.holderFacts(),
        kept: holders.kept,
        // With no question recorded there is no other folder it could mean than the worker's own.
        answer: asked ? undefined : answer,
        testsBranch,
        onLock: holders.onLock,
        procs: holders.procs,
        lowDisk: () => this.lowDiskHold()
      }));
      if (clone.discarded) noteDiscard(clone.discarded);
      if (!('cwd' in clone)) return await refuse(clone.error, clone.dirty, clone.hold, clone.busyHolder, clone.lowDisk);
      noteSaved(clone.saved ?? []);
      cwd = clone.cwd;
      preparedBranch = branch;
      prior = clone.prior && !await branchContains(r.entry.repo, branch, clone.prior.branch) ? { ...clone.prior, apart: true } : clone.prior;
      if (parked.length) prior = { ...(prior ?? { holder: parked[0].holder, branch: parked[0].branch }), parked: parked.map(({ branch: on, sha }) => ({ branch: on, sha })) };
      // Read after the clone, which can pin a prior holder's detached commits on a new branch of the card.
      otherBranches = await otherCardBranches(wanted, branch);
      if (otherBranches.length) this.appendLog({ kind: 'card-clone-other-branches', agentId: meta.id, card: id, branch, others: otherBranches });
      const moved = movedTestsReady(card.testsReady as NonNullable<HiveTask['testsReady']> | undefined, branch, cwd);
      if (moved) this.patchTask(id, { testsReady: moved });
      // A former holder's branch need not carry the card id, so the dropped ones join the same start line.
      otherBranches = [...new Set([...otherBranches, ...await settlePriorBranches(this, id, r.entry.repo, [branch, ...(r.entry.base ? [r.entry.base] : [])])])];
      this.spawnRefusalSeen.delete(`${meta.id}|${id}`);
      this.cloneHolds.delete(meta.id);
      this.lastCloneRefusal.delete(meta.id);
      const now = asTask(this.cardRecord(id));
      if (now?.dirtyWorktreeWait || now?.dirtyWorktreeResolution || now?.branchHeldWait || now?.branchRelease || now?.lowDiskWait) this.patchTask(id, { dirtyWorktreeWait: undefined, dirtyWorktreeResolution: undefined, branchHeldWait: undefined, branchRelease: undefined, lowDiskWait: undefined });
      if (this.submoduleWarned(`${meta.id}|${id}|${cwd}`, clone.warnings ?? [])) this.appendLog({ kind: 'card-clone-submodule-warning', agentId: meta.id, card: id, warnings: clone.warnings ?? [] });
      if (clone.parked) {
        // A parked clone is clean, so a retry cannot park again: one log line and one mail.
        const { branch: from, sha, count } = clone.parked;
        this.appendLog({ kind: 'card-clone-parked', agentId: meta.id, card: id, branch: from, sha, files: count });
        this.send({ to: 'god', act: 'inform', digest: true, subject: `${meta.name}: parked leftover work on ${from}`, body: `${cwd} held ${count} uncommitted files on ${from} when card ${id} started. The harness committed them there as ${sha.slice(0, 7)}; review or merge that branch if the work is wanted.` });
      }
      if (clone.rescued) {
        // The branch now holds the commits, so a retry finds nothing to rescue: one log line, one note on the card the commit names.
        const { branch: saved, sha, message } = clone.rescued;
        const named = rescuedCardId(message, ((this.readLedger() ?? []) as HiveTask[]).map((t) => t?.id).filter((x): x is string => typeof x === 'string'));
        this.appendLog({ kind: 'card-clone-rescued', agentId: meta.id, card: id, branch: saved, sha, named });
        if (named) try { this.appendCardNote(named, `harness: ${meta.name}'s worktree was on a detached HEAD at ${sha.slice(0, 7)}, on no branch; saved as branch ${saved} when card ${id} started`); } catch { /* best-effort */ }
      }
      // A clone of a node repo runs its tests on the main checkout's node_modules.
      const deps = await linkWorktreeDeps(r.entry.repo, cwd);
      if (!deps.ok) console.error(`[hive] linking node_modules into ${cwd} failed: ${deps.error}`);
      if (card.hotFile) await recordHotFileStart.call(this, id, r.entry.repo, cwd, meta.id);
    }
  }
  if (cwd === own) mkdirSync(own, { recursive: true });
  let layer: KindLayer | null = null;
  // Only Claude and Codex workers start on a pack; other engines take the start folder alone.
  if (withLayer) try {
    const manifest = readContextManifest(root);
    this.lintManifestOnce(manifest);
    layer = kindLayer(manifest, card ? currentStep(card).kind : undefined);
  } catch (e) {
    // Shown, not returned as `degraded`: the spawn itself is whole, only its kind layer is missing.
    const message = `${(e as Error).message} ${meta.name} starts on the core alone.`;
    console.error(`[hive] ${message}`);
    this.appendLog({ kind: 'context-manifest-missing', agentId: meta.id, error: String(e) });
    this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'context-manifest', message });
  }
  return { cwd, ...(preparedBranch ? { branch: preparedBranch } : {}), ...(prior ? { prior } : {}), ...(otherBranches.length ? { otherBranches } : {}), ...(copyNote ? { copyNote } : {}), layer, skills: skillNames(join(claudeConfigDir(), 'skills')), agents: agentNames(join(claudeConfigDir(), 'agents')) };
}



/** A ledger record read back as the card it is. */
const asTask = (r: Record<string, unknown> | null): (HiveTask & { notes?: string }) | undefined => (r ?? undefined) as (HiveTask & { notes?: string }) | undefined;

/** Every scratch root a card's worktrees may sit under. */
export const cardScratchRoots = (): string[] => [...new Set([hiveScratchRoot(), join(homedir(), HIVE_SCRATCH_NAME)])];

/** Ends every unanswered dirty-worktree wait the next start would not write again; the pool pass calls it before
 *  it plans a claim. An answered wait is left for the start, which alone applies the answer. */
export async function liftDirtyWaits(this: HiveManager): Promise<void> {
  for (const card of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
    const w = card.dirtyWorktreeWait;
    if (!w || card.status === 'done' || card.dirtyWorktreeResolution === 'keep' || card.dirtyWorktreeResolution === 'discard') continue;
    const lift = (): boolean => this.patchTask(card.id, { dirtyWorktreeWait: undefined });
    // A question about a worker's own folder concerns nobody once another agent holds the card. A card nobody
    // holds (a refused start releases its pool claim) keeps it: the answer must still reach the folder it named.
    if (w.own && card.assignee && card.assignee !== w.holder) { lift(); continue; }
    // A pool start parks a holder's files, so only a park or discard that failed still asks anything.
    if (card.assignment === 'pool' && !w.parkFailed) { lift(); continue; }
    const [status, head] = await Promise.all([gitRun(w.path, ['status', '--porcelain', '--untracked-files=all']), gitRun(w.path, ['rev-parse', 'HEAD'])] as const);
    const clean = status.out !== null && cardRows(w.path, status.out.split('\n').filter((l) => l.trim())).length === 0;
    const moved = head.out !== null && !!w.head && head.out.trim() !== w.head;
    const gone = status.out === null && !existsSync(w.path);
    if (clean || moved || gone || await dirtyWaitExempt.call(this, card, w)) lift();
  }
}

/** Whether a start would now pass over the worktree a wait names (cardClone.holderExemption). */
async function dirtyWaitExempt(this: HiveManager, card: HiveTask, w: NonNullable<HiveTask['dirtyWorktreeWait']>): Promise<boolean> {
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  const root = project ? this.root() : null;
  const r = root ? cardRepoEntry(root, project, (card as { fence?: unknown }).fence) : undefined;
  if (!r?.ok || !r.entry.repo) return false;
  const claimant = card.assignee ? this.registry().agents[card.assignee] : undefined;
  // With nobody assigned there is no claimant's worktree: a folder that names no agent.
  const own = realLoose(join(hiveScratchRoot(), claimant?.id ?? '-unassigned-'));
  const scratchRoots = cardScratchRoots().map(realLoose);
  const ready = (card.testsReady ?? {}) as { branch?: string };
  try {
    const branch = await cardBranch({ repo: r.entry.repo, agentName: claimant?.name ?? w.holder, cardId: card.id, base: r.entry.base, testsBranch: ready.branch, text: cardText(card), own, scratchRoots });
    return !!await holderExemption({ repo: r.entry.repo, branch, base: r.entry.base, own, scratchRoots, kept: card.dirtyWorktreeKept }, { path: w.path, branch: w.branch });
  } catch (e) {
    if (e instanceof CardContextError) return false;
    throw e;
  }
}



/** What holderUse reads about a branch holder, each as it is when asked. */
export function holderFacts(this: HiveManager): Pick<CloneRequest, 'liveHolder' | 'queuedUnityRuns' | 'queuedJobs' | 'folderOpen'> {
  const root = this.root()!;
  return {
    liveHolder: (id) => this.liveHolder(id),
    queuedUnityRuns: queuedRunsFor(root),
    queuedJobs: (id, worktree) => jobsIn(join(root, 'agents', id), this.workspaceOf(id)?.cwd ?? null, worktree),
    folderOpen: (id, worktree) => folderOpen(worktree, this.readProcs(), sessionFolders(id).map((s) => s.pid))
  };
}

/** Ends every branch-held wait that branchHeldWaitEnds says is over; the pool pass calls it before it plans a claim.
 *  The pool claims its own cards again; any other card's worker gets the one start it was refused. */
export async function liftBranchHeldWaits(this: HiveManager): Promise<void> {
  for (const card of (this.tasks() as { tasks?: HiveTask[] }).tasks ?? []) {
    const w = card.branchHeldWait;
    if (!w || card.status === 'done') continue;
    const head = await gitRun(w.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const state = holderState(factsForClaimant(this.holderFacts(), w.holder, card.assignee), w.holder, w.path);
    // runsOnly: the claimant's own card folder, still off the card branch and its claimant live, so only its runs count.
    const over = w.runsOnly ? state.queuedUnity === 0 : branchHeldWaitEnds({ ...state, checkedOut: head.out?.trim() ?? null }, w.branch, card.id);
    if (!over || !this.patchTask(card.id, { branchHeldWait: undefined })) continue;
    const now = asTask(this.cardRecord(card.id));
    if (now?.assignee && now.assignment !== 'pool' && (now.status === 'todo' || now.status === 'doing')) this.startFreshIfFree(now.assignee, card.id);
  }
}

/** Ends every low-disk wait whose reason is gone: space is back, unreadable or unguarded, or the card is closed, has
 *  another owner, or now starts in another repo. It clears the field and starts nothing. */
export async function liftLowDiskWaits(this: HiveManager): Promise<void> {
  const root = this.root();
  const cards = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []).filter((c) => c.lowDiskWait);
  if (!root || !cards.length) return;
  const low = this.lowDiskHold();
  for (const card of cards) {
    const w = card.lowDiskWait!;
    const r = cardRepoEntry(root, String(card.project ?? '').trim(), (card as { fence?: unknown }).fence);
    if (!low || card.status === 'done' || (card.assignee && card.assignee !== w.holder) || !r.ok || r.entry.repo !== w.repo) this.patchTask(card.id, { lowDiskWait: undefined });
  }
}

/** Why a new Unity checkout must wait for free space now; null when it may go ahead. */
export function lowDiskHold(this: HiveManager): LowDiskHold | null {
  const root = this.root();
  if (!root) return null;
  // Settings that cannot be read hold nothing, like a free-space reading that cannot.
  try { return holdFor({ hiveRoot: root, settings: this.lowDiskDeps.settings(), readFree: this.lowDiskDeps.readFree }); } catch { return null; }
}

/** A live agent as a branch holder: the card the ledger has it on, whether it is between turns, and what its session is on. */
export function liveHolder(this: HiveManager, agentId: string): LiveHolder | null {
  const starting = sessionStarting(agentId); // no PTY yet, and its folder is already being made
  if (!starting && !this.isLive(agentId)) return null;
  const card = openCards(agentId, this.ledgerTasks() as NudgeCard[])[0] as (NudgeCard & { testsReady?: unknown }) | undefined;
  const testsBranchOf = (c: unknown): { testsBranch?: string } => {
    const branch = (c as { testsReady?: { branch?: unknown } | null } | null | undefined)?.testsReady?.branch;
    return typeof branch === 'string' && branch ? { testsBranch: branch } : {};
  };
  const on = starting ? undefined : this.sessionCardOf(agentId);
  const cwds = sessionFolders(agentId).map((s) => s.cwd);
  let atRest = false;
  try { atRest = !starting && this.agentAtRestSource?.(agentId) === true; } catch (e) { console.error('[hive] at-rest check failed:', e); }
  return {
    card: String(card?.id ?? '') || null,
    atRest,
    atRestKnown: !starting && !!this.agentAtRestSource,
    ...testsBranchOf(card),
    ...(on && cwds.length && cwds.every((d) => d !== null) ? { session: { card: on, ...testsBranchOf(this.cardRecord(on)), cwds } } : {})
  };
}



/** Links the user's skills into a worker's CODEX_HOME/skills, the folder Codex scans:
 *  each ~/.claude/skills/<name>/ with a SKILL.md, then ~/.codex/skills/<name>/ for names
 *  not already taken. Symlinks, so edits in ~/.claude flow through. Codex's own .system
 *  folder and anything that is not our symlink are left alone; links whose source is
 *  gone are removed. */
export function linkSkillsForCodex(this: HiveManager, dest: string, userCodexHome: string, only?: Set<string>): void {
  try {
    mkdirSync(dest, { recursive: true });
    const sources = new Map<string, string>();
    const claudeSkills = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills');
    const bases = [claudeSkills, join(userCodexHome, 'skills')];
    for (const base of bases) {
      let names: string[] = [];
      try { names = readdirSync(base); } catch { continue; }
      for (const n of names) {
        if (n.startsWith('.') || sources.has(n) || (only && !only.has(n))) continue;
        if (existsSync(join(base, n, 'SKILL.md'))) sources.set(n, join(base, n));
      }
    }
    for (const n of readdirSync(dest)) {
      const p = join(dest, n);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(p); } catch { continue; }
      if (!st.isSymbolicLink()) continue;
      const target = readlinkSync(p);
      const ours = bases.some((b) => dirname(target) === b);
      if (ours && sources.get(n) !== target) unlinkSync(p);
    }
    for (const [n, src] of sources) {
      const p = join(dest, n);
      let present = true;
      try { lstatSync(p); } catch { present = false; }
      if (!present) symlinkSync(src, p, 'dir');
    }
  } catch (e) { console.error('[hive] linking skills for codex failed:', e); }
}



export function exposeCodexDataDirs(this: HiveManager, home: string, userHome: string, agentId: string): void {
  for (const kind of ['sessions', 'archived_sessions'] as const) {
    try { this.exposeCodexDataDir(home, userHome, agentId, kind); }
    catch (e) { console.error(`[hive] exposeCodexDataDir(${kind}) failed:`, e); }
  }
}



export function moveCodexDataDir(this: HiveManager, from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    cpSync(from, to, { recursive: true, force: false, errorOnExist: true });
    removeTreeSync(from);
  }
}



export function exposeCodexDataDir(this: HiveManager, home: string,
  userHome: string,
  agentId: string,
  kind: 'sessions' | 'archived_sessions'): void {
  const root = this.root();
  if (!root) return;
  if (!agentId || basename(agentId) !== agentId || agentId === '.' || agentId === '..') {
    throw new Error(`invalid agent id: ${agentId}`);
  }
  const source = join(home, kind);
  const scanRoot = join(userHome, kind, 'munder-difflin');
  const hiveId = createHash('sha1').update(root).digest('hex').slice(0, 12);
  const target = join(scanRoot, hiveId, agentId);

  let sourceStat: ReturnType<typeof lstatSync> | null = null;
  try { sourceStat = lstatSync(source); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }

  if (sourceStat?.isSymbolicLink()) {
    let current: string | null = null;
    try { current = realpathSync(source); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      unlinkSync(source);
      sourceStat = null;
    }
    if (current) {
      const rel = relative(realpathSync(scanRoot), current);
      const scope = dirname(rel);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)
        && dirname(scope) === '.' && basename(rel) === agentId) return;
      throw new Error(`${source} points outside ${scanRoot}`);
    }
  }
  if (sourceStat && !sourceStat.isDirectory()) throw new Error(`${source} is not a directory`);

  mkdirSync(dirname(target), { recursive: true });
  if (sourceStat) {
    if (existsSync(target)) {
      if (readdirSync(target).length > 0) throw new Error(`${source} and ${target} both contain data`);
      removeTreeSync(target);
    }
    this.moveCodexDataDir(source, target);
  } else if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
  }

  try {
    symlinkSync(target, source, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    if (!existsSync(source) && existsSync(target)) {
      try { this.moveCodexDataDir(target, source); } catch { /* data remains at target */ }
    }
    throw e;
  }
}



/** Remove rollout directories moved under the user's standard Codex scan
 *  roots before a full hive reset removes the isolated CODEX_HOME links. */
export function removeExposedCodexData(this: HiveManager): void {
  const root = this.root();
  if (!root) return;
  const agents = join(root, 'agents');
  if (!existsSync(agents)) return;
  const userHome = join(homedir(), '.codex');

  for (const entry of readdirSync(agents, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const kind of ['sessions', 'archived_sessions'] as const) {
      const source = join(agents, entry.name, '.codex', kind);
      try {
        if (!lstatSync(source).isSymbolicLink()) continue;
        const target = realpathSync(source);
        const scanRoot = realpathSync(join(userHome, kind, 'munder-difflin'));
        const rel = relative(scanRoot, target);
        const scope = dirname(rel);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)
          || dirname(scope) !== '.' || basename(rel) !== entry.name) continue;
        removeTreeSync(target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error('[hive] removeExposedCodexData failed:', e);
        }
      }
    }
  }
}



/** Pi (earendil-works) bridge. Pi has a rich `pi.on(event, …)` lifecycle but no
 *  Claude-shaped hook file; instead we drop a bundled EXTENSION into a PER-AGENT
 *  PI_CODING_AGENT_DIR (so the user's global ~/.pi is never mutated) that, when Pi
 *  loads it, posts cth-hook-shaped payloads to HIVE_SOCK on tool_call/agent_end and
 *  auto-approves tool calls when the floor is in auto mode (HIVE_AUTO_APPROVE).
 *  Emitting an `agent_end`→`Stop` keeps the harness status in step (→ idle), which
 *  lets the renderer idle inbox-wake nudge deliver mail. Returns the per-agent dir
 *  for PI_CODING_AGENT_DIR.
 *
 *  LIVE-UNVERIFIED: Pi's exact extension-discovery path + event API need BYOK keys
 *  to confirm; this is written best-effort and wrapped so a wrong guess can never
 *  break the spawn. The renderer nudge is the guaranteed drain regardless. */
export function installPiHooks(this: HiveManager, dir: string): string {
  const home = join(dir, '.pi-agent');
  try {
    // Pi discovers extensions under its agent dir; we write to the documented
    // `extensions/` location (and keep it isolated per agent).
    const extDir = join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, 'hive-bridge.js'), PI_EXTENSION, 'utf8');
    // A manifest so Pi auto-loads the extension on start (best-effort; harmless if
    // Pi ignores it). Kept minimal and hive-authored.
    const manifest = { name: 'munder-hive-bridge', version: '0.3.1', main: 'extensions/hive-bridge.js', auto: true };
    writeFileSync(join(home, 'extensions.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const userPiDir = join(homedir(), '.pi', 'agent');
    for (const fileName of ['models.json', 'models-store.json'] as const) {
      try {
        const data = readFileSync(join(userPiDir, fileName), 'utf8');
        writeFileSync(join(home, fileName), data, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[hive] installPiHooks copy ${fileName} failed:`, e);
      }
    }
  } catch (e) { console.error('[hive] installPiHooks failed:', e); }
  return home;
}



/** OpenCode (anomalyco/opencode) bridge — god Decision 1 (native plugin, not proxy).
 *  OpenCode has no Claude-shaped Stop hook, but its plugin API exposes a real
 *  `session.idle` lifecycle event. We drop a bundled PLUGIN into a PER-AGENT config
 *  dir's `plugin/` folder (OpenCode auto-loads `*.js` plugins from there) that posts
 *  HIVE_SOCK payloads on tool.execute.before/after + session.idle — the same
 *  Stop→drain semantics as codex's hooks, provider-agnostic, no traffic interception.
 *  Returns the config dir for OPENCODE_CONFIG_DIR (isolates from ~/.config/opencode).
 *
 *  LIVE-UNVERIFIED: plugin auto-load + session.idle firing + the inject path need
 *  BYOK keys to confirm; written best-effort, wrapped so it can't break the spawn.
 *  The renderer idle inbox-wake nudge is the guaranteed drain fallback. */
export function installOpenCodePlugin(this: HiveManager, dir: string, theme?: 'light' | 'dark'): string {
  const home = join(dir, '.opencode');
  try {
    // Theme: OpenCode's `system` theme keeps the terminal's own fg/bg (xterm's,
    // which already follows the app theme) and builds its greys from the
    // detected background, so it reads right on light AND dark. Written to
    // tui.json (current builds) and opencode.json (older builds read `theme`
    // there and migrate it; the migration skips when tui.json already exists).
    // Per-agent dir only, the user's ~/.config/opencode is never touched.
    if (theme) {
      mkdirSync(home, { recursive: true });
      const choice = { theme: 'system' };
      writeFileSync(join(home, 'tui.json'), JSON.stringify({ $schema: 'https://opencode.ai/tui.json', ...choice }, null, 2), 'utf8');
      writeFileSync(join(home, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...choice }, null, 2), 'utf8');
    }
    // BOTH `plugin/` and `plugins/`. OpenCode's current docs specify `plugins/`
    // (plural); older builds — and the shape this bridge was originally written
    // against — auto-load from `plugin/` (singular). Since the whole bridge is
    // LIVE-UNVERIFIED (no BYOK keys to prove which the installed version reads),
    // guessing one of them is a coin flip whose losing side is silent: the plugin
    // simply never loads and the agent's only inbox drain becomes the renderer
    // nudge. Writing the same ~2KB file twice costs nothing, is idempotent, and
    // is correct whichever directory the installed OpenCode actually scans.
    for (const name of ['plugin', 'plugins']) {
      const pluginDir = join(home, name);
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(join(pluginDir, 'hive-bridge.js'), OPENCODE_PLUGIN, 'utf8');
    }
  } catch (e) { console.error('[hive] installOpenCodePlugin failed:', e); }
  return home;
}



/** Crush (charmbracelet/crush) proxy routing. Crush has NO base-URL env override, so
 *  the generic proxy env-rewrite is a no-op for it; instead we write a per-agent
 *  CRUSH_GLOBAL_CONFIG whose standard providers' `base_url` all point at the loopback
 *  proxy (so whatever model the worker picks, its LLM traffic routes through the
 *  sidecar → synthesized Status/Stop/cost → status goes idle → the terminal
 *  work-order + renderer nudge deliver mail). A per-agent CRUSH_GLOBAL_DATA isolates
 *  session state from the user's global ~/.config/crush. Keys ride BYOK env vars
 *  (Crush reads ANTHROPIC_API_KEY/OPENAI_API_KEY/… directly), so none are written
 *  here. `api` follows the proxy's wire shape (advisory). Returns the config + data
 *  paths for the spawn env.
 *
 *  LIVE-UNVERIFIED: the single-upstream proxy serves one provider/endpoint shape at a
 *  time — for full synthesized events pick a model whose provider matches the
 *  configured upstream (or a local OpenAI-compatible endpoint). Cross-provider mixing
 *  is humanQA; the renderer nudge still delivers mail regardless. */
export function installCrushConfig(this: HiveManager, dir: string, loopbackUrl: string, api: 'openai' | 'anthropic', theme?: 'light' | 'dark'): { config: string; data: string } {
  const config = join(dir, 'crush.json');
  const data = join(dir, '.crush-data');
  try {
    mkdirSync(data, { recursive: true });
    // Override base_url → loopback for ONLY the provider whose wire-shape matches
    // the proxy (`api`): the single-upstream sidecar forwards bytes unchanged, so
    // routing a different-wire/host provider (e.g. anthropic when api='openai', or
    // openrouter/groq which are openai-wire but different hosts) through it would
    // hit the wrong endpoint and the call would fail. Those are left to their real
    // upstreams (working calls, un-proxied — no synthesized events, but mail still
    // drains via the renderer nudge + the pty-quiescence idle fallback). For the
    // default god (openai-wire) and a local OpenAI-compatible endpoint this routes
    // through the proxy cleanly. Cross-provider Crush-via-proxy is on-device
    // live-verify (Dwight verify-crush MF1; the default god model is openai-wire to
    // match). Literal loopback (Dwight's b1 — no ${VAR} expansion edge cases);
    // Crush merges config so only base_url is rewritten.
    const wireProvider = api === 'anthropic' ? 'anthropic' : 'openai';
    const providers: Record<string, { base_url: string }> = { [wireProvider]: { base_url: loopbackUrl } };
    // Theme: Crush ships one (dark) palette and no light theme, but
    // `options.tui.transparent` stops it painting its own background, so it
    // sits on xterm's, which follows the app theme. Set whenever the app
    // passes a theme, dark included, so both modes look the same way.
    const options = theme ? { tui: { transparent: true } } : undefined;
    writeFileSync(config, JSON.stringify(options ? { providers, options } : { providers }, null, 2), 'utf8');
  } catch (e) { console.error('[hive] installCrushConfig failed:', e); }
  return { config, data };
}



/** Grok lifecycle-hook bridge → live hive status, session capture, guarded
 *  inbox delivery, and operator gates for `grok` workers.
 *
 *  Grok supports the same hook events and decision vocabulary as Claude Code,
 *  but its stdin payload uses camelCase keys. A small adapter normalizes those
 *  keys to HookServer's Claude-shaped contract. The hook is installed in the
 *  user's global Grok hook directory because global hooks are trusted and
 *  Grok sessions/resume stay in the user's normal GROK_HOME. The adapter is
 *  strictly scoped by AGENT_ID, so ordinary Grok sessions exit without doing
 *  anything. Best-effort and idempotent. */
export function installGrokHooks(this: HiveManager): void {
  const root = this.root();
  const home = this.userConfigHome;
  if (!root || !home) return;
  try {
    const shim = join(root, 'bin', 'grok-hook.cjs');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(shim, GROK_HOOK_SHIM, 'utf8');
    const tool = (matcher?: string, limit = {}) => ({
      ...(matcher ? { matcher } : {}),
      // Let Grok apply its event-aware defaults (5s normally, 600s for Stop), except on
      // PreToolUse: Grok runs the call when a hook times out, so the shim must refuse first.
      // Grok is a HOOK bridge (not a proxy sidecar), so it is hit by the same
      // `node: command not found` 127 — bundled node here too.
      hooks: [{ type: 'command', command: this.nodeRun(shim), ...limit }]
    });
    const hooks = {
      PreToolUse: [tool('.*', { timeout: PRE_TOOL_ENGINE_TIMEOUT_SEC })],
      PostToolUse: [tool('.*')],
      Stop: [tool()],
      SubagentStop: [tool('.*')],
      SessionStart: [tool('.*')],
      UserPromptSubmit: [tool()],
      PreCompact: [tool('.*')],
      PostCompact: [tool('.*')]
    };
    const hookDir = join(home, '.grok', 'hooks');
    mkdirSync(hookDir, { recursive: true });
    writeFileSync(
      join(hookDir, 'munder-hive.json'),
      JSON.stringify({ hooks }, null, 2),
      'utf8'
    );
  } catch (e) { console.error('[hive] installGrokHooks failed:', e); }
}



/** Write the live fleet snapshot Michael reads (`fleet.json`, gitignored).
 *  Best-effort — called from a timer, must never throw. */
/** fleet.json as this process last wrote it, even while that write is still queued. */
export function readFleet<T>(this: HiveManager, root: string): T {
  const p = join(root, 'fleet.json');
  const queued = this.snapshots.latest(p);
  if (queued === undefined) return this.readJson<T>(p, {} as T);
  try { return JSON.parse(queued) as T; } catch { return {} as T; }
}



/** fleet.json as last written (or queued). */
export function fleet(this: HiveManager): unknown {
  const root = this.root();
  return root ? this.readFleet<unknown>(root) : {};
}



/** Write a message straight into `toId`'s inbox/.done: on record, never woken for. */
export function fileHandled(this: HiveManager, partial: Partial<HiveMessage>, toId: string, from: string): HiveMessage | null {
  const msg = this.normalize(partial, from);
  const done = join(this.agentDir(toId), 'inbox', '.done');
  if (!existsSync(join(this.agentDir(toId), 'inbox'))) return null;
  mkdirSync(done, { recursive: true });
  this.atomicWriteJson(join(done, `${msg.id}.json`), msg);
  this.appendLog({ kind: 'filed-handled', from: msg.from, to: toId, id: msg.id, subject: msg.subject });
  return msg;
}



export function writeFleetSnapshot(this: HiveManager, snapshot: unknown): void {
  const root = this.root();
  if (!root) return;
  const s = snapshot && typeof snapshot === 'object' ? (snapshot as Record<string, unknown>) : null;
  const key = s ? JSON.stringify({ agents: s.agents, hiveCommit: s.hiveCommit }) : JSON.stringify(snapshot);
  const now = typeof s?.ts === 'number' ? s.ts : Date.now();
  if (key === this.lastFleetSnapshotKey && now - this.lastFleetSnapshotWriteMs < 10_000) return;
  this.lastFleetSnapshotKey = key;
  this.lastFleetSnapshotWriteMs = now;
  this.snapshots.write(join(root, 'fleet.json'), JSON.stringify(snapshot, null, 2));
}



/** Is this agent the hive's god/orchestrator? */
export function isGod(this: HiveManager, agentId: string): boolean {
  try {
    const reg = this.registry();
    return reg.godId === agentId || !!reg.agents[agentId]?.isGod;
  } catch { return false; }
}



/** Recorded provider for an agent (defaults to 'claude' for legacy entries). */
export function agentProvider(this: HiveManager, agentId: string): string {
  try {
    const p = this.registry().agents[agentId]?.provider;
    return typeof p === 'string' && p.length > 0 ? p : 'claude';
  } catch { return 'claude'; }
}



/**
 * A compact, one-shot LIVE ROSTER line built from `fleet.json` — injected into
 * god's context as `additionalContext` on SessionStart and every
 * UserPromptSubmit (see HookServer).
 *
 * Why: fleet.json/registry.json are always fresh on disk (8s snapshot +
 * syncDormancyWithRoster on boot + PTY-exit archiving), but god's CONTEXT is not.
 * After an app restart god resumes a session whose transcript still describes
 * the OLD floor, and it will happily message agents that no longer exist. It is
 * told to read fleet.json, but "told to" is not "always knows" — so we push the
 * truth in on every turn instead. One line, so the cost is negligible.
 *
 * `ctxOf` (optional, supplied by HookServer) lets the caller layer the LIVE
 * context-window occupancy on top of the disk snapshot — each agent gets a
 * `ctx NN%` so god can see at a glance whose context is nearly full when it
 * routes work. The cumulative `tokens` field tracks spend. The callback reads
 * current window occupancy from the provider when available.
 *
 * Returns null when there is nothing to say (no hive, no snapshot, no agents),
 * so the hook stays a no-op rather than injecting noise.
 */
export function rosterContext(this: HiveManager, ctxOf?: (agentId: string) => { tokens: number; limit: number } | undefined): string | null {
  const root = this.root();
  if (!root) return null;
  try {
    const fleetPath = join(root, 'fleet.json');
    const raw = this.snapshots.latest(fleetPath) ?? readFileSync(fleetPath, 'utf8');
    const snap = JSON.parse(raw) as {
      ts?: number;
      agents?: Array<{
        id: string; name?: string; role?: string; isGod?: boolean;
        breaker?: string; tokens?: number; usd?: number;
        lastTool?: string | null; lastActiveSecAgo?: number | null; activityUnknown?: boolean; inboxBacklog?: number;
        onHold?: boolean; dormant?: boolean; off?: boolean;
        sdkWake?: { running: boolean; stalled?: boolean };
      }>;
    };
    const agents = Array.isArray(snap.agents) ? snap.agents : [];
    if (!agents.length) return null;

    const ago = (s: number | null | undefined): string =>
      typeof s !== 'number' ? 'unknown'
        : s < 90 ? `${s}s ago`
          : s < 5400 ? `${Math.round(s / 60)}m ago`
            : `${Math.round(s / 3600)}h ago`;

    // Cap the list so a big floor can't crowd out the actual prompt. The
    // remainder is still counted, and fleet.json is one Read away.
    // A dormant agent gets no row, only the count (card 881): about ten of them repeated on every prompt.
    const MAX = 24;
    const dormant = agents.filter((a) => a.dormant && !a.off).length;
    const listedAgents = agents.filter((a) => !a.dormant || a.off);
    const shown = listedAgents.slice(0, MAX);
    let anyCtx = false;
    let anyHold = false;
    const rows = shown.map((a) => {
      if (a.off) return `${a.id}${a.name ? ` "${a.name}"` : ''} (${a.role ?? 'agent'}, OFF)`;
      // A headless SDK wake has no PTY: name it, and name a stalled one, so the Boss does not read it as idle.
      const sdkBit = a.sdkWake?.running ? (a.sdkWake.stalled ? 'headless wake STALLED' : 'headless wake running') : undefined;
      const bits = [a.role ?? 'agent', ...(sdkBit ? [sdkBit] : []),
        typeof a.lastActiveSecAgo === 'number' ? `active ${ago(a.lastActiveSecAgo)}` : a.activityUnknown ? 'activity unknown' : 'no activity yet'];
      if (a.tokens) bits.push(`${Math.round(a.tokens / 1000)}k tok`);
      if (a.usd) bits.push(`$${a.usd.toFixed(2)}`);
      if (a.inboxBacklog) bits.push(`inbox ${a.inboxBacklog}`);
      if (a.breaker && a.breaker !== 'ok' && a.breaker !== 'none') bits.push(`breaker ${a.breaker}`);
      if (a.isGod) bits.push('you');
      // First in the row after the role would be louder, but this reads in
      // the same scan as `breaker` and `inbox`, and god already treats those
      // as routing signals.
      if (a.onHold) { bits.push('ON HOLD — 1:1 with the human'); anyHold = true; }
      // Live context-window occupancy lets god see
      // which agents are near-full when routing, instead of guessing from the
      // cumulative token count. Clamp to 0-100; a fresh meter can briefly
      // report more than 100% before a window rotation.
      const cw = ctxOf?.(a.id);
      if (cw && cw.limit > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((cw.tokens / cw.limit) * 100)));
        bits.push(`ctx ${pct}%`);
        anyCtx = true;
      }
      return `${a.id}${a.name ? ` "${a.name}"` : ''} (${bits.join(', ')})`;
    });
    const more = listedAgents.length > shown.length ? ` +${listedAgents.length - shown.length} more` : '';
    const age = typeof snap.ts === 'number' ? ago(Math.round((Date.now() - snap.ts) / 1000)) : 'unknown';

    return `[LIVE ROSTER — auto-injected from ${join(root, 'fleet.json')}, snapshot ${age}] `
      + `${agents.length} agent(s) on the floor: ${rows.join('; ')}.${more} `
      + (dormant
        ? `${dormant} dormant agent(s) not listed: asleep by design, not stalled; a todo/doing card assigned to one or a direct message wakes it, `
          + `and their ids are in ${fleetPath} (or write ${join(root, 'wake-requests')}/<agentId>.json to wake one). `
        : '')
      + 'This is the CURRENT floor and it SUPERSEDES any roster earlier in this conversation — '
      + 'agents you remember that are absent here have been archived or killed, so do not message them. '
      + (anyCtx
        ? '`ctx NN%` = live window occupancy; absent = not yet reported (unknown, not empty). '
        : '')
      + (anyHold
        ? 'An agent marked `ON HOLD — 1:1 with the human` is UNAVAILABLE: the human is working '
          + 'with them directly. Do NOT message them, do NOT dispatch to them, and do NOT count '
          + 'them when picking an owner. Route to someone else, or say the work is waiting. They '
          + 'are still running and their terminal is alive, so this is not a reason to archive '
          + 'them or spawn a replacement. The human flips it off when they are done. '
        : '')
      + 'Route work to someone on this list, or to a dormant agent, before spawning anyone new.';
  } catch { return null; }
}


export function logTail(this: HiveManager, n = 200): unknown[] {
  const root = this.root();
  if (!root) return [];
  const p = join(root, 'log.jsonl');
  const onDisk = existsSync(p) ? readTailLines(p, n) : '';
  let size = 0;
  try { size = statSync(p).size; } catch { /* no log yet */ }
  const text = this.appends.withUnwritten(p, onDisk, size);
  const lines = text.trim().split('\n').filter(Boolean);
  return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
}



/** Resolves once every queued log, ledger and snapshot write is on disk. */
export async function flushWrites(this: HiveManager): Promise<void> {
  await Promise.all([this.appends.flush(), this.snapshots.flush()]);
}



/** Process exit: write whatever is still queued, synchronously. */
export function flushWritesSync(this: HiveManager): void {
  this.appends.flushSync();
  this.snapshots.flushSync();
}



export function listMessages(this: HiveManager, dir: string): HiveMessage[] {
  if (!this.store.exists(dir)) return [];
  return this.store.readdir(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => this.readMessageFile(join(dir, f)))
    .filter((m): m is HiveMessage => m !== null);
}



/**
 * Record an agent's process exit so a death has a durable cause.
 *
 * Before this, an agent killed by its provider crashing was archived with
 * `{kind:'archive', agentId, archived:true}` and NOTHING else — no exit code,
 * no signal, no output. A two-second SIGILL death and a completed agent were
 * indistinguishable in the only record the hive keeps, and the crash banner
 * lived solely in a UI terminal pane. Observed live 2026-08-24: Michael's
 * `claude` CLI panicked 923ms into startup and left no trace on disk.
 *
 * Split by design:
 *   - log.jsonl  gets structured, non-sensitive fields (code, signal, path).
 *   - crashes/   gets the raw tail, and is gitignored — see ensureHive.
 * A normal exit writes nothing at all; this is a diagnostic, not an audit log.
 */
export function recordAgentExit(this: HiveManager, agentId: string,
  info: { exitCode?: number; signal?: number; tail?: string; command?: string; sentBy?: KillRecord; suspects?: ProcRow[] }): boolean {
  const root = this.root();
  if (!root) return false;
  const { exitCode, signal, tail, command } = info;
  // A signal means killed (SIGILL/SIGSEGV/SIGKILL); node-pty reports exitCode 0
  // in that case, so signal must be checked independently of the code.
  const abnormal = (typeof signal === 'number' && signal !== 0) || (typeof exitCode === 'number' && exitCode !== 0);
  if (!abnormal) return false;

  let tailPath: string | null = null;
  if (tail && tail.length) {
    try {
      const dir = join(root, 'crashes');
      mkdirSync(dir, { recursive: true });
      // Colons are illegal in filenames on Windows and awkward everywhere.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, '_');
      const p = join(dir, `${stamp}-${safeId}.log`);
      const header = [
        `agent:    ${agentId}`,
        `exitCode: ${String(exitCode)}`,
        `signal:   ${String(signal)}`,
        command ? `command:  ${command}` : null,
        `captured: ${new Date().toISOString()}`,
        `--- last ${tail.length} bytes of pty output ---`,
        ''
      ].filter(Boolean).join('\n');
      writeFileSync(p, header + tail, 'utf8');
      tailPath = p;
    } catch { /* a diagnostic must never break teardown */ }
  }

  this.appendLog({
    kind: 'agent-exit',
    agentId,
    exitCode: exitCode ?? null,
    signal: signal ?? null,
    abnormal: true,
    tailPath,
    // Card 813: whether a Camp kill path sent the signal; when none did, who could have.
    ...(typeof signal === 'number' && signal !== 0
      ? info.sentBy
        ? { sender: 'camp', sentBy: { caller: info.sentBy.caller, reason: info.sentBy.reason, ageMs: Date.now() - info.sentBy.at } }
        : { sender: 'not-camp', suspects: info.suspects ?? [] }
      : {})
  });
  return true;
}



/** Refile a wake request main already filed under .done/ to .failed/ with `error`: the
 *  floor could not start the worker, and a .done that started nothing reads as success. */
export function failWakeRequest(this: HiveManager, id: string, error: string): boolean {
  const root = this.root();
  if (!root || !/^[A-Za-z0-9._-]+$/.test(id)) return false;
  const dir = join(root, 'wake-requests');
  const done = join(dir, '.done', `${id}.json`);
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(readFileSync(done, 'utf8')) as Record<string, unknown>; } catch { /* filed without a body */ }
  try {
    mkdirSync(join(dir, '.failed'), { recursive: true });
    writeFileSync(join(dir, '.failed', `${id}.json`), JSON.stringify({ ...body, error: error.slice(0, 300), failedAt: new Date().toISOString() }, null, 2));
    if (existsSync(done)) unlinkSync(done);
  } catch (e) {
    console.error('[wake] could not refile request', id, e);
    return false;
  }
  this.appendLog({ kind: 'wake-request', agentId: id, error });
  return true;
}
