// Card 827: the merge gate's side of the game-writing check (pure rules in playerTextInspiration.ts and
// writingSkillUse.ts). A done whose review returns unrequested wording, or has an unreadable skill load, is held once
// for the Boss. His keep, cut and accept are task patches; the sweep (with the heldAsk sweep) acts on them,
// re-drives released dones and drops holds on closed cards.
import type { HiveManager } from './hive';
import { branchMergeOf } from './hiveBossHold';
import { approvedMergeKey } from './hiveInfraHold';
import { approvedHeldLine } from './bossHoldRouting';
import type { HiveMessage, HiveTask, PlayerTextDone, ReviewWait, UntoldHold } from './hiveTypes';
import type { MergeReviewer, WritingReviewInput } from './mergeReview';
import { cardOwner, PLAYER_TEXT_HOLD_SUBJECT } from '../shared/settleHandoff';
import { commitLoad, isPatchKey, planWritingHold } from './writingSkillUse';
import { mergeRoster } from './harnessFfMergeRepo';

export const WRITING_LOAD_HOLD_SUBJECT = 'game-writing load could not be verified';
type Review = Awaited<ReturnType<MergeReviewer['reviewBranch']>>;
type Initial = PlayerTextDone['initial'];

/** The writing opt both merge-review callers pass, so the Boss's keep, cut and accepts reach every review. */
export function writingReviewInput(card: HiveTask | undefined, read?: (sid: string) => string | undefined): WritingReviewInput {
  return {
    approved: card?.playerTextApproved ?? [],
    cut: card?.playerTextCut ?? [],
    loadOf: (sha, commitMs, patchId) => commitLoad({ models: card?.models, sha, commitMs, accepted: card?.writingLoadAccepted ?? [], read, patchId })
  };
}

const quoted = (strings: readonly string[]): string => strings.map((s) => `«${s}»`).join(', ');

const wordingWhy = (strings: readonly string[]): string => `adds ${PLAYER_TEXT_HOLD_SUBJECT}: ${quoted(strings)}. task-patch playerTextAnswer "keep" to merge it, or "cut" to send it back`;

/** Sends the Boss mail a hold still owes, then marks it sent. The mark is written with the hold, so a stop between the
 *  two is made good by the next done or sweep. `tellBoss` stands in for holdForBoss on an approved merge; the sweep has
 *  no such caller and writes that line itself. */
function tellUntold(hive: HiveManager, cardId: string, field: 'playerTextHold' | 'writingLoadHold', godId: string, tellBoss?: (why: string) => void): void {
  const read = () => ((hive.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === cardId) ?? undefined;
  const card = read();
  const untold = card?.[field]?.untold;
  if (!card || !untold || (field === 'playerTextHold' && card.playerTextHold?.answer)) return;
  const approval = untold.approved ? card.approveAction : undefined;
  if (tellBoss) tellBoss(untold.why);
  else if (approval) {
    const answer = card.humanQA?.filter((e) => e.q === approval.q && e.a).pop()?.a ?? '';
    hive.mailBossAnswer(card, approval.q ?? '', answer, approvedHeldLine(approval.branch, untold.why), false, true);
  } else hive.holdForBoss(untold.sender, godId, untold.initial, field === 'playerTextHold' ? PLAYER_TEXT_HOLD_SUBJECT : WRITING_LOAD_HOLD_SUBJECT, untold.why, true);
  const sent = read()?.[field];
  if (sent) hive.patchTask(cardId, { [field]: { ...sent, untold: undefined } } as Partial<Omit<HiveTask, 'id'>>);
}

/** Records on the card the wording a review's blocking player-text findings name, so the Boss's keep has its strings.
 *  A later review that names none drops them: a keep must not approve wording no finding names any more. */
export function notePlayerTextFlagged(hive: HiveManager, cardId: string, blocking: Review['blocking']): void {
  const strings = [...new Set(blocking.flatMap((f) => f.playerText ?? []))];
  if (!strings.length && !((hive.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === cardId)?.playerTextFlagged) return;
  hive.patchTask(cardId, { playerTextFlagged: strings.length ? strings : undefined } as Partial<Omit<HiveTask, 'id'>>);
}

/** A head's stored verdict, noted as it is read: its send-back has no fresh review to note the wording a keep approves. */
export function storedReview(hive: HiveManager, cardId: string, reviewer: MergeReviewer, repo: string, head: string): ReturnType<MergeReviewer['reviewStatus']> {
  const status = reviewer.reviewStatus(repo, head);
  if (status.state === 'blocking' || status.state === 'clean') notePlayerTextFlagged(hive, cardId, reviewer.openBlocking?.(repo, head) ?? []);
  return status;
}

/** After a review with no blocking finding: true when the done is held for the Boss, so the caller returns. `tip` is
 *  the worker's commit behind `head` (a scratch rebase moves `head` with no new work): a hold made for another tip
 *  holds a superseded done, so it is rewritten and mailed again. `tellBoss` replaces holdForBoss for a hold on a
 *  merge Lime already approved: holdForBoss would hand that merge to the Boss for a new yes. */
export function holdPlayerText(this: HiveManager, sender: string, godId: string, msg: HiveMessage | undefined, initial: Initial | { branch: string; cardId?: string }, head: string, rev: Pick<Review, 'blocking' | 'textAsk' | 'unknownLoads'>, tip: string = head, tellBoss?: (why: string) => void): boolean {
  if (!initial.cardId) return false;
  notePlayerTextFlagged(this, initial.cardId, rev.blocking);
  if (rev.blocking.length > 0) return false;
  const card = ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === initial.cardId) ?? undefined;
  if (!card) return false;
  // A hold on an approved merge ends that attempt. The resume sweep skips a held card anyway, and must try again once the
  // Boss's keep or accept lifts the hold, without waiting for a restart.
  const retryOnceLifted = (): void => { if (card.approveAction) this.approvedMergeTries.delete(approvedMergeKey(card.id, card.approveAction)); };
  // The heldAsk path has no done to re-drive: a keep there releases the held merge ask instead.
  const done: PlayerTextDone | undefined = msg && 'repo' in initial ? { sender, msg, initial: { ...initial, head } } : undefined;
  if (rev.unknownLoads?.length) {
    const standing = card.writingLoadHold?.head === tip ? card.writingLoadHold : undefined;
    const plan = planWritingHold({ unknownKeys: rev.unknownLoads, accepted: card.writingLoadAccepted ?? [], hold: standing });
    if (plan.action === 'none' && standing) {
      tellUntold(this, initial.cardId, 'writingLoadHold', godId, tellBoss);
      return true;
    }
    if (plan.action === 'hold') {
      const why = `${WRITING_LOAD_HOLD_SUBJECT}: ${plan.keys.filter((k) => !isPatchKey(k)).join(', ')} (no readable Claude transcript for the commit's session). Check it, then task-patch writingLoadAccept: true to accept, or send it back`;
      const untold: UntoldHold = { why, sender, initial: { ...initial, head: tip }, ...(tellBoss ? { approved: true } : {}) };
      this.patchTask(initial.cardId, { writingLoadHold: { keys: plan.keys, head: tip, owner: cardOwner(card), ...(done ? { done } : {}), untold } } as Partial<Omit<HiveTask, 'id'>>);
      this.appendLog({ kind: 'player-text-load-hold', id: initial.cardId, head, keys: plan.keys });
      retryOnceLifted();
      tellUntold(this, initial.cardId, 'writingLoadHold', godId, tellBoss);
      return true;
    }
  }
  if (!rev.textAsk?.length) return false;
  const open = card.playerTextHold;
  const same = open && open.strings.length === rev.textAsk.length && rev.textAsk.every((s) => open.strings.includes(s));
  if (same && open.head === tip) {
    tellUntold(this, initial.cardId, 'playerTextHold', godId, tellBoss);
    return true;
  }
  // A keep or cut not yet swept, and an old question of Camp's, are about the wording: the sweep still acts on them.
  const answer = same ? open.answer : undefined;
  const untold: UntoldHold = { why: wordingWhy(rev.textAsk), sender, initial: { ...initial, head: tip }, ...(tellBoss ? { approved: true } : {}) };
  this.patchTask(initial.cardId, { playerTextHold: { strings: rev.textAsk, head: tip, owner: cardOwner(card), ...(done ? { done } : {}), ...(answer ? { answer } : { untold }), ...(open?.q ? { q: open.q } : {}) } } as Partial<Omit<HiveTask, 'id'>>);
  this.appendLog({ kind: 'player-text-hold', id: initial.cardId, head: tip, strings: rev.textAsk });
  retryOnceLifted();
  tellUntold(this, initial.cardId, 'playerTextHold', godId, tellBoss);
  return true;
}

/** The Boss's keep or cut on held wording: keep approves the strings and releases the done; cut sends the card back. */
export function answerPlayerTextHold(this: HiveManager, task: HiveTask, verdict: 'keep' | 'cut'): void {
  const hold = task.playerTextHold;
  if (!hold) return;
  const union = (xs: string[] | undefined): string[] => [...new Set([...(xs ?? []), ...hold.strings])];
  if (verdict === 'keep') {
    // The keep is the ruling on this hold, so it lifts the hold too: an approved merge never lands on a card the Boss holds.
    // A hold for any other reason stays.
    const held = String(task.bossTriage?.reason ?? '').includes(PLAYER_TEXT_HOLD_SUBJECT);
    // A boss-held review without its bossTriage is invalid, and the next route pass mails the worker to send the done
    // again. On an accept at this head the redrive owns the card as its merge review, which a restart also replays.
    const review = task.review as Partial<ReviewWait> | undefined;
    const stranded = (held || !task.bossTriage) && review?.stage === 'boss-held';
    const passed = task.reviewPassed?.head;
    const next = passed && hold.done ? { ...review, by: this.reviewerId(task.project) ?? 'harness', stage: 'merge-review', head: passed, done: this.storedDone(hold.done.msg), requestedAt: new Date().toISOString() } : undefined;
    this.patchTask(task.id, { playerTextApproved: union(task.playerTextApproved), playerTextHold: undefined, ...(held ? { bossTriage: undefined } : {}), ...(stranded ? { review: next } : {}), ...(hold.done ? { playerTextRedrive: hold.done } : {}) } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'player-text-keep', id: task.id, strings: hold.strings });
    if (!hold.done && task.heldAsk) void this.driveHeldAsk(task.id).catch(() => undefined);
    return;
  }
  this.patchTask(task.id, { playerTextCut: union(task.playerTextCut), playerTextHold: undefined } as Partial<Omit<HiveTask, 'id'>>);
  const worker = hold.done?.sender ?? cardOwner(task);
  const body = `The Boss cut ${quoted(hold.strings)}; remove it from ${hold.done?.initial.branch ?? 'the branch'}, then send your done again.`;
  const out = this.applyRework('harness', { id: 'player-text-cut', from: 'harness', to: worker, act: 'request', subject: `Rework ${task.id}: cut wording`, body, rework: task.id, escalate: false, timestamp: new Date().toISOString() } as unknown as HiveMessage);
  this.appendLog({ kind: 'player-text-cut', id: task.id, strings: hold.strings, ok: !!out?.ok });
  if (out && !out.ok) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${task.id}: your cut was not sent back`, body: `The send-back was refused: ${out.reason ?? 'unknown'}. Send it back yourself; it must remove ${quoted(hold.strings)}.` }, 'harness');
}

/** Restart-safe: acts on the Boss's keep or cut, re-drives released dones, and drops holds on closed or reassigned cards.
 *  A wording hold from before card 827 still carries the question Camp wrote Lime: it is withdrawn and the Boss told. */
export async function sweepPlayerTextHolds(this: HiveManager, minGapMs = 0): Promise<void> {
  const now = Date.now();
  if (minGapMs && now - this.playerTextSweptAt < minGapMs) return;
  this.playerTextSweptAt = now;
  const read = () => ((this.readLedger() ?? []) as Array<HiveTask | null>).filter((t): t is HiveTask => !!t && !!(t.playerTextHold || t.writingLoadHold || t.playerTextRedrive));
  const godId = this.registry().godId ?? 'god';
  for (const { id } of read()) {
    // Read again: an earlier card's re-drive can take minutes, and another sweep may have handled this one.
    let card = read().find((t) => t.id === id);
    if (!card) continue;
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
    // A stop between saving a hold and mailing it leaves the mail owed.
    tellUntold(this, id, 'playerTextHold', godId);
    tellUntold(this, id, 'writingLoadHold', godId);
    card = read().find((t) => t.id === id);
    if (!card) continue;
    const hold = card.playerTextHold;
    if (hold?.q) {
      const { q, ...kept } = hold;
      const humanQA = (card.humanQA ?? []).map((e) => (e.q === q && !e.a && !e.dismissedAt ? { ...e, dismissedAt: new Date().toISOString() } : e));
      const initial = hold.done ? hold.done.initial : { branch: String(branchMergeOf(this, card)?.branch ?? card.approveAction?.branch ?? id), head: hold.head, cardId: id };
      this.patchTask(id, { playerTextHold: { ...kept, untold: { why: wordingWhy(hold.strings), sender: held ?? owner, initial } }, humanQA } as Partial<Omit<HiveTask, 'id'>>);
      tellUntold(this, id, 'playerTextHold', godId);
      continue;
    }
    if (hold?.answer) {
      this.answerPlayerTextHold(card, hold.answer);
      card = read().find((t) => t.id === id);
    }
    const done = card?.playerTextRedrive;
    if (!card || !done || card.playerTextHold || card.writingLoadHold) continue;
    this.patchTask(card.id, { playerTextRedrive: undefined } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'player-text-redrive', id: card.id, head: done.initial.head });
    const roster = mergeRoster(this.registry().agents);
    await this.runPreMergeReviewAndFinish(done.sender, godId, done.msg, done.initial, this.readLedger() ?? [], roster, false).catch(() => undefined);
  }
}
