// Card 827: the merge gate's side of the game-writing check (pure rules in playerTextInspiration.ts and
// writingSkillUse.ts). A done whose review returns unrequested wording is held with one PLAYER_TEXT_ASK for Lime;
// a done with an unreadable skill load is held once for the Boss. Keep, cut and the Boss accept are answered here,
// and the sweep (with the heldAsk sweep) re-drives released dones and drops holds on closed cards.
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask, HumanQA, PlayerTextDone } from './hiveTypes';
import type { MergeReviewer, WritingReviewInput } from './mergeReview';
import { cardOwner } from '../shared/settleHandoff';
import { commitLoad, planWritingHold } from './writingSkillUse';

export const PLAYER_TEXT_ASK = 'PLAYER TEXT:';
export const WRITING_LOAD_HOLD_SUBJECT = 'game-writing load could not be verified';
type Review = Awaited<ReturnType<MergeReviewer['reviewBranch']>>;
type Initial = PlayerTextDone['initial'];

/** The writing opt both merge-review callers pass, so Lime's keep and cut and the Boss accepts reach every review. */
export function writingReviewInput(card: HiveTask | undefined, read?: (sid: string) => string | undefined): WritingReviewInput {
  return {
    approved: card?.playerTextApproved ?? [],
    cut: card?.playerTextCut ?? [],
    loadOf: (sha, commitMs) => commitLoad({ models: card?.models, sha, commitMs, accepted: card?.writingLoadAccepted ?? [], read })
  };
}

export function playerTextAskQ(cardId: string, strings: readonly string[]): string {
  return `${PLAYER_TEXT_ASK} ${cardId} adds wording the card did not ask for: ${strings.map((s) => `«${s}»`).join(', ')}. Reply keep to merge it, or cut to send it back for removal.`;
}

/** After a review with no blocking finding: true when the done is held (Boss load hold, or Lime's text ask), so the caller returns.
 *  `tellBoss` replaces holdForBoss for a load hold on a merge Lime already approved: holdForBoss would put a new merge ask to him. */
export function holdPlayerText(this: HiveManager, sender: string, godId: string, msg: HiveMessage | undefined, initial: Initial | { branch: string; cardId?: string }, head: string, rev: Pick<Review, 'blocking' | 'textAsk' | 'unknownLoads'>, tellBoss?: (why: string) => void): boolean {
  if (!initial.cardId || rev.blocking.length > 0) return false;
  const card = ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === initial.cardId) ?? undefined;
  if (!card) return false;
  // The heldAsk path has no done to re-drive: a keep there releases the held merge ask instead.
  const done: PlayerTextDone | undefined = msg && 'repo' in initial ? { sender, msg, initial: { ...initial, head } } : undefined;
  if (rev.unknownLoads?.length) {
    const plan = planWritingHold({ unknownKeys: rev.unknownLoads, accepted: card.writingLoadAccepted ?? [], hold: card.writingLoadHold });
    if (plan.action === 'none' && card.writingLoadHold) return true;
    if (plan.action === 'hold') {
      this.patchTask(initial.cardId, { writingLoadHold: { keys: plan.keys, head, owner: cardOwner(card), ...(done ? { done } : {}) } } as Partial<Omit<HiveTask, 'id'>>);
      this.appendLog({ kind: 'player-text-load-hold', id: initial.cardId, head, keys: plan.keys });
      const why = `${WRITING_LOAD_HOLD_SUBJECT}: ${plan.keys.join(', ')} (no readable Claude transcript for the commit's session). Check it, then task-patch writingLoadAccept: true to accept, or send it back`;
      if (tellBoss) tellBoss(why);
      else this.holdForBoss(sender, godId, initial, WRITING_LOAD_HOLD_SUBJECT, why, true);
      return true;
    }
  }
  if (!rev.textAsk?.length) return false;
  const open = card.playerTextHold;
  const same = open && open.strings.length === rev.textAsk.length && rev.textAsk.every((s) => open.strings.includes(s));
  if (same && !(card.humanQA ?? []).some((e) => e.q === open!.q && (e.answeredAt || e.dismissedAt))) return true;
  const askedAt = new Date().toISOString();
  const q = playerTextAskQ(initial.cardId, rev.textAsk);
  const entry: HumanQA = { q, askedAt };
  this.patchTask(initial.cardId, { humanQA: [...(card.humanQA ?? []), entry], playerTextHold: { strings: rev.textAsk, head, q, askedAt, owner: cardOwner(card), ...(done ? { done } : {}) } } as Partial<Omit<HiveTask, 'id'>>);
  this.appendLog({ kind: 'player-text-ask', id: initial.cardId, head, strings: rev.textAsk });
  return true;
}

/** Lime's reply to a PLAYER_TEXT_ASK: keep approves the strings and re-drives the done; cut sends the card back.
 *  Returns the note for the Boss's digest line, or undefined when the answer is not about the hold. */
export function answerPlayerTextHold(this: HiveManager, task: HiveTask, q: string, a: string): string | undefined {
  const hold = task.playerTextHold;
  if (!hold || hold.q !== q) return undefined;
  const verdict = /^\s*keep\b/i.test(a) ? 'keep' : /^\s*cut\b/i.test(a) ? 'cut' : undefined;
  if (!verdict) return `Lime's answer is neither keep nor cut, so ${task.id} stays held at the merge gate for its wording; settle it with Lime.`;
  const union = (xs: string[] | undefined): string[] => [...new Set([...(xs ?? []), ...hold.strings])];
  if (verdict === 'keep') {
    this.patchTask(task.id, { playerTextApproved: union(task.playerTextApproved), playerTextHold: undefined, ...(hold.done ? { playerTextRedrive: hold.done } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'player-text-keep', id: task.id, strings: hold.strings });
    if (hold.done) void this.sweepPlayerTextHolds(0).catch(() => undefined);
    else if (task.heldAsk) void this.driveHeldAsk(task.id).catch(() => undefined);
    return `Lime kept ${hold.strings.length} string(s) on ${task.id}; the harness re-runs its merge review and merge.`;
  }
  this.patchTask(task.id, { playerTextCut: union(task.playerTextCut), playerTextHold: undefined } as Partial<Omit<HiveTask, 'id'>>);
  const worker = hold.done?.sender ?? cardOwner(task);
  const body = `Lime cut ${hold.strings.map((s) => `«${s}»`).join(', ')}; remove it from ${hold.done?.initial.branch ?? 'the branch'}, then send your done again.`;
  const out = this.applyRework('harness', { id: 'player-text-cut', from: 'harness', to: worker, act: 'request', subject: `Rework ${task.id}: Lime cut wording`, body, rework: task.id, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage);
  this.appendLog({ kind: 'player-text-cut', id: task.id, strings: hold.strings, ok: !!out?.ok });
  return out && !out.ok ? `Lime cut wording on ${task.id}, but the send-back was refused: ${out.reason ?? 'unknown'}; send it back yourself.` : `Lime cut wording on ${task.id}; sent back to ${worker || 'the pool'}.`;
}

/** Restart-safe: re-drives dones released by keep or a Boss accept, and drops holds (dismissing the open ask) on closed or reassigned cards. */
export async function sweepPlayerTextHolds(this: HiveManager, minGapMs = 0): Promise<void> {
  const now = Date.now();
  if (minGapMs && now - this.playerTextSweptAt < minGapMs) return;
  this.playerTextSweptAt = now;
  const cards = ((this.readLedger() ?? []) as Array<HiveTask | null>).filter((t): t is HiveTask => !!t && !!(t.playerTextHold || t.writingLoadHold || t.playerTextRedrive));
  const godId = this.registry().godId ?? 'god';
  for (const card of cards) {
    // A closed card, or one now owned by someone other than the worker the hold was made for, has no done left to release.
    const held = card.playerTextHold?.owner ?? card.writingLoadHold?.owner ?? (card.playerTextHold ?? card.writingLoadHold ?? { done: card.playerTextRedrive }).done?.sender;
    const owner = cardOwner(card);
    if (card.status === 'done' || (held && owner && owner !== held)) {
      const q = card.playerTextHold?.q;
      const humanQA = q ? (card.humanQA ?? []).map((e) => (e.q === q && !e.answeredAt && !e.dismissedAt ? { ...e, dismissedAt: new Date().toISOString() } : e)) : card.humanQA;
      this.patchTask(card.id, { playerTextHold: undefined, writingLoadHold: undefined, playerTextRedrive: undefined, humanQA } as Partial<Omit<HiveTask, 'id'>>);
      this.appendLog({ kind: 'player-text-hold-dropped', id: card.id });
      continue;
    }
    const done = card.playerTextRedrive;
    if (!done || card.playerTextHold || card.writingLoadHold) continue;
    this.patchTask(card.id, { playerTextRedrive: undefined } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'player-text-redrive', id: card.id, head: done.initial.head });
    const roster = Object.entries(this.registry().agents ?? {}).map(([id, a]) => ({ id, name: (a as { name?: string }).name }));
    await this.runPreMergeReviewAndFinish(done.sender, godId, done.msg, done.initial, this.readLedger() ?? [], roster, false).catch(() => undefined);
  }
}
