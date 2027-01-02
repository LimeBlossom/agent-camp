// Card 417: a card whose branch is already on its target closes as merged (closeIfLanded) instead of being reviewed,
// sent back or held. The base is worked out, never stored: the target's commit as of the card's createdAt. Landed means
// the head is not an ancestor of that base or of the branch's creation point (the branch did real work) and every commit in base..head is on the target
// (an ancestor, or a patch-identical copy). Eligibility (status, last step, the close gates) is decided before any write;
// anything unreadable or refused leaves the card on its normal path. A reopened card can keep its old landed branch while
// the new work sits on another one, so the branch and head the caller is acting on must count as landed too.
import { spawnSync } from './childProcess';
import { existsSync } from 'node:fs';
import type { HiveManager } from './hive';
import { claudeOpen } from './claudeCardState';
import type { HiveTask } from './hiveTypes';
import { landedIn, type GitRun } from './stalePassedReview';
import { planTaskMessage } from './taskPatch';
import { resolveRepoKind, targetBranch } from './harnessFfMerge';
import { currentStep } from '../shared/cardSteps';

export type LandedCloseOutcome = 'closed' | 'held' | 'not-landed';

const GIT_TIMEOUT_MS = 15000;
const SHORT_SHA_LENGTH = 8;
/** Statuses a landed close may move to done; done, declined and the rest are left alone. */
const OPEN_STATUSES: readonly string[] = ['todo', 'doing', 'blocked'];

const gitIn: GitRun = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** No steps field, or the current step is the last one: a card with steps left is never closed whole. */
function atLastStep(card: HiveTask): boolean {
  const steps = (card as { steps?: unknown }).steps;
  if (!Array.isArray(steps) || steps.length === 0) return true;
  const cur = currentStep(card as Parameters<typeof currentStep>[0]);
  return cur.number === cur.total;
}

/** What the caller is acting on: the branch and head it would review, send back or hold, its merge target, and the done
 *  that names the branch when the caller has none. Required, so no caller closes a card without saying what it holds. */
export interface HeldWork { branch?: string; head?: string; target?: string; done?: { from?: string; subject?: string; body?: string } }

/** The head to close on and the target it is on, or undefined when the card or the held work does not count as landed. */
function landedHead(hive: HiveManager, card: HiveTask, held: HeldWork): { head: string; target: string; base: string; branch: string; repo: string } | undefined {
  // The live repo map is keyed by merge kind ('Camp'), not project name ('PokeCamp'), and ffMergeDeps.repos is set only in tests.
  const deps = typeof hive.ffRepoDeps === 'function' ? hive.ffRepoDeps() : undefined;
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  const repo = kind ? deps?.repos?.[kind] : undefined;
  const branch = typeof card.branch === 'string' ? card.branch : '';
  const createdMs = Date.parse(String((card as { createdAt?: unknown }).createdAt ?? ''));
  if (!kind || !repo || !branch || !Number.isFinite(createdMs) || !existsSync(repo)) return undefined;
  // The caller's merge target, else the branch the merge gate merges this kind into.
  const target = held.target || targetBranch(kind, deps?.bases);
  if (!target) return undefined;
  // The target as of the card's creation; none (the card predates the target's history) fails closed.
  const base = gitIn(repo, ['rev-list', '-1', `--before=${new Date(createdMs).toISOString()}`, target]).stdout.trim();
  if (!base) return undefined;
  const own = landedTip(repo, branch, base, target);
  if (!own) return undefined;
  // What the caller did not say is read from the done, the way a review picks its branch and head.
  const named = held.branch && held.head ? {} : hive.reviewMergeInfo(card, held.done ?? card.review?.done);
  const heldBranch = held.branch || named.branch || branch;
  const heldHead = held.head || named.head;
  const head = heldBranch === branch ? own : landedTip(repo, heldBranch, base, target);
  if (!head || (heldHead && !onTarget(repo, heldHead, target))) return undefined;
  return { head, target, base, branch: heldBranch, repo };
}

/** landedIn, with unreadable git (an unknown sha included) counted as not landed. */
function onTarget(repo: string, head: string, target: string): boolean {
  try { return landedIn(gitIn, repo, head, target); } catch { return false; }
}

/** The branch's tip when it did work of its own since `base` and all of it is on the target. */
function landedTip(repo: string, branch: string, base: string, target: string): string | undefined {
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  const head = gitIn(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).stdout.trim();
  if (!head) return undefined;
  // A head at or behind the base did no work of its own and is never closed as merged.
  const behind = gitIn(repo, ['merge-base', '--is-ancestor', head, base]);
  if (behind.status !== 1) return undefined;
  // A head at or behind where the branch was cut did no work either (a branch forked from a moved target with no
  // commits of its own). The branch's oldest reflog entry is its creation point; none readable fails closed.
  const created = gitIn(repo, ['reflog', 'show', '--format=%H', ref]).stdout.trim().split('\n').filter(Boolean).pop();
  if (!created || gitIn(repo, ['merge-base', '--is-ancestor', head, created]).status !== 1) return undefined;
  return onTarget(repo, head, target) ? head : undefined;
}

/** Closes a card whose branch is already on the target: done, merge record and note in one patch, then the merge
 *  bookkeeping. A card held for the Boss (bossTriage) closes too: its work is on the target, so the hand merge it waits
 *  for has nothing left to merge. Owed merge-review verdicts refuse the close (the same gate a Boss close takes) and the
 *  card stays on its normal path; the refusal is logged. Idempotent: a done card is not touched. */
export function closeIfLanded(this: HiveManager, cardId: string, heldWork: HeldWork): LandedCloseOutcome {
  // Fail closed on a host without card storage (a bare test stand-in): nothing to close.
  if (typeof this.cardRecord !== 'function') return 'not-landed';
  const card = this.cardRecord(cardId) as HiveTask | null | undefined;
  // An unreviewed ~/.claude change is work the target cannot show.
  if (!card || !OPEN_STATUSES.includes(String(card.status ?? '')) || !atLastStep(card) || claudeOpen(card)) return 'not-landed';
  const landed = landedHead(this, card, heldWork);
  if (!landed) return 'not-landed';
  const { head, target, base } = landed;
  const held = card.bossTriage ? ` (it was held for the Boss: ${String((card.bossTriage as { reason?: unknown }).reason ?? 'no reason')})` : '';
  const mergedLine = `merged ${head.slice(0, SHORT_SHA_LENGTH)} into ${target}`;
  const result = `${landed.branch} @ ${head.slice(0, SHORT_SHA_LENGTH)} was already on ${target}; closed as merged with no review${held}.`;
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const tokens = (card as { tokens?: unknown }).tokens;
  // Planned against the ledger before anything is written: a refusal (owed verdicts, any close gate) changes nothing.
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, status: 'done', result, notesAppend: mergedLine, ...(tokens ? { tokens } : {}) } });
  if (!p.ok || p.kind !== 'patch') {
    this.appendLog({ kind: 'landed-close-refused', id: cardId, head, target, reason: p.ok ? `unexpected plan ${p.kind}` : p.reason });
    return 'not-landed';
  }
  const review = { ...((card.review as Record<string, unknown> | undefined) ?? {}), merged: { head, target, source: head, repo: landed.repo } } as HiveTask['review'];
  const outcome = this.closeTask(cardId, { ...(p.patch as Partial<Omit<HiveTask, 'id'>>), review, reviewPassed: undefined, bossTriage: undefined });
  if (outcome === 'refused') {
    this.appendLog({ kind: 'landed-close-refused', id: cardId, head, target, reason: 'the ledger changed under the close' });
    return 'not-landed';
  }
  // Merge bookkeeping (suite runs, replays, a hand-merge wait line) after the close; it works on any status.
  this.markCardMerged(cardId, head, target, head);
  this.appendLog({ kind: outcome === 'held' ? 'landed-close-held' : 'landed-close', id: cardId, head, target, base, held: !!card.bossTriage });
  return outcome;
}
