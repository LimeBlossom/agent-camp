// HiveManager: route a Boss hold to where it can be acted on (cards held for the Boss rot, so only a ruling stays there).
// Each function is a HiveManager method; hive.ts keeps a one-line delegate, so call it as this.name().
import { type BossHoldCause, classifyBossHold, cardsHeldForBoss } from '../shared/bossHold';
import { bossCompactResumeText } from '../shared/hiveNudge';
import * as fs from 'node:fs';
import { type JudgedStill, copyAndEmbedImages } from './campTools';
import { mergeAskOwed, approvalAskBody, approvalReviewMedia, approvalWorkerLine, askNeedsMedia, noReviewImageInstruction, approvalSourceOf, rebaseInstruction } from './bossHoldRouting';
import { hasOpenAsk } from '../shared/openAsk';
import { liveMergeApproval } from '../shared/liveApproval';
import { declaresNetHigher } from './harnessFfMerge';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { planTaskMessage } from './taskPatch';
import { cardNeedsVisualVerdict, noVisualVerdictInstruction } from './visualVerdict';
import { isLeftoverMergeAsk, isMergeAskText, retireAsk } from './limeFailedAsk';
import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from './autoUnblockDependents';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export interface BossHoldRoute { reason: string; source?: Record<string, unknown> }

interface AskRefusal { why: 'no-visual-verdict' | 'no-review-image'; note: string; reason?: string }

/** The media a merge ask on `card` must show, or why today's rules refuse to post it. Posting and the Camp-start recheck share it. */
function mergeAskMedia(hive: HiveManager, card: HiveTask, raw: Record<string, unknown>, action: ReturnType<typeof approvalSourceOf>): { images: string[]; videos: string[]; judged?: JudgedStill } | { refusal: AskRefusal } {
  let judged: JudgedStill | undefined;
  // Card 650: visual cards require a valid Snivy PASS at the current resolved branch head before asking Lime.
  if (cardNeedsVisualVerdict(raw, action)) {
    const { tip, pass } = hive.visualPassAtHead(card, action);
    if (!pass.ok) return { refusal: { why: 'no-visual-verdict', note: noVisualVerdictInstruction(card.id, tip, pass.reason), reason: pass.reason } };
    judged = { imagePath: pass.verdict.imagePath, question: pass.verdict.question ?? '', addedBy: 'the harness' };
  }
  if (!askNeedsMedia(raw) && !judged) return { images: [], videos: [] };
  const media = approvalReviewMedia(raw as never, hive.root() ?? '', (p) => fs.existsSync(p));
  const images = judged ? [judged.imagePath, ...media.images.filter((p) => p !== judged.imagePath)] : media.images;
  // A visual or bug-fix ask with nothing to look at is refused: the worker adds review images, then sends done again.
  return images.length || media.videos.length ? { images, videos: media.videos, judged } : { refusal: { why: 'no-review-image', note: noReviewImageInstruction(card.id) } };
}

/** Puts the instruction on the card and hands it back to its worker; an unowned card only gets the note, once. */
function returnRefused(hive: HiveManager, cardId: string, note: string): boolean {
  const ledger = (hive.ledgerBatch?.tasks ?? hive.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  if (!card) return false;
  const author = cardAuthor(card as never);
  if (author && hive.askForFreshDone(cardId, author, { subject: `Send your done again for ${cardId}`, body: note, note })) return true;
  if (cardOwner(card)) return false;
  // Re-refused with the instruction already on the card: do not stack the same note again.
  const noted = JSON.stringify((card as { notes?: unknown }).notes ?? '').includes(JSON.stringify(note).slice(1, -1));
  if (noted) return hive.patchTask(cardId, { review: undefined, bossTriage: undefined });
  const np = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), body: { id: cardId, notesAppend: note } });
  return np.ok && np.kind === 'patch' && hive.patchTask(cardId, { ...(np.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, bossTriage: undefined });
}

/** Card 596, at Camp start: withdraws every open merge ask the harness wrote that today's posting rules would refuse, or
 *  whose card is already back with its worker. Asks Lime answered or the Boss wrote are never touched. Returns the card ids. */
export function recheckOpenMergeAsks(this: HiveManager): string[] {
  const out: string[] = [];
  for (const { id } of (this.readLedger() ?? []) as HiveTask[]) {
    const read = (): HiveTask | undefined => ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === id);
    const card = read();
    if (!card || card.status === 'done' || isBacklogged(card)) continue;
    for (const ask of (card.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt && e.askedBy === 'harness' && isMergeAskText(e.q))) {
      try {
        const leftover = isLeftoverMergeAsk(card, ask);
        let refusal: { why: string; note: string; reason?: string } | undefined;
        if (leftover) refusal = { why: 'leftover', note: `${id}: the open merge ask was withdrawn because this card was already sent back. Fix what the send-back names, then send your done again.` };
        else {
          // The ask itself is not evidence that the card had an earlier image ask; the media it embeds does count as shown.
          const raw = { ...card, humanQA: (card.humanQA ?? []).filter((e) => e !== ask), brief: `${card.brief ?? ''}\n${ask.q}` } as unknown as Record<string, unknown>;
          const media = mergeAskMedia(this, card, raw, card.approveAction?.q === ask.q ? card.approveAction : approvalSourceOf(raw));
          if ('refusal' in media) refusal = media.refusal;
        }
        if (!refusal) continue;
        // A leftover ask's card already has its instructions; only one still blocked on the ask has to move.
        const stays = leftover && (card.status !== 'blocked' || isCardBlocked(card, (this.readLedger() ?? []) as HiveTask[]));
        if (!stays && !returnRefused(this, id, refusal.note) && !this.requeuePoolCard(id, refusal.note, { approveAction: undefined })) continue;
        const after = read();
        if (!after) continue;
        const humanQA = retireAsk(after, ask.q, new Date().toISOString(), 'Withdrawn at Camp start: the posting rules refuse this ask.');
        const patch: Partial<HiveTask> = {
          ...(humanQA ? { humanQA } : {}),
          ...(after.approveAction?.q === ask.q ? { approveAction: undefined } : {}),
          ...((after.review as { by?: unknown } | undefined)?.by === 'lime' ? { review: undefined } : {})
        };
        if (Object.keys(patch).length) this.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>);
        this.appendLog({ kind: 'merge-ask-withdrawn', id, why: refusal.why, ...(refusal.reason ? { reason: refusal.reason } : {}) });
        out.push(id);
      } catch (e) { console.error(`[merge-ask-recheck] ${id} failed:`, e); }
    }
  }
  return out;
}

/** Sends one held card where it can be acted on. True when routed (the caller skips the Boss hold and mail); false leaves the hold to the caller. */
export function routeBossHold(this: HiveManager, cardId: string, cause: BossHoldCause, o: BossHoldRoute): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  if (!card || card.status === 'done') return false;
  const now = new Date().toISOString();
  if (cause === 'approval') {
    if (hasOpenAsk(card)) { this.refreshReviewWaitAsk(cardId); return false; }
    const raw = card as unknown as Record<string, unknown>;
    const netHigher = declaresNetHigher(raw);
    // Card 467: nothing to merge means nothing to approve; the hold stays with the caller (no Lime ask).
    if (!netHigher && !mergeAskOwed(raw, o.source)) return false;
    // Review-only art gate (no branch to merge): its verdict goes to the Boss on close, never as a merge ask to Lime, whatever flag is set.
    if (askNeedsMedia(raw) && raw.bugFix !== true && !approvalSourceOf(raw, o.source)) return false;
    const action = approvalSourceOf(raw, o.source);
    let images: string[] = [];
    let videos: string[] = [];
    const media = mergeAskMedia(this, card, raw, action);
    let refused = 'refusal' in media ? media.refusal : undefined;
    if (!refused && 'images' in media && (media.images.length || media.videos.length)) {
      // Same checks ask_lime runs: size, no upscaled capture; the copies land where Lime's views serve media.
      try {
        const copied = copyAndEmbedImages({ hiveRoot: this.root() ?? '', agentId: 'harness', questionMd: '', images: media.images, videos: media.videos, refuseUnreadable: true, judged: media.judged });
        images = copied.copiedPaths.slice(0, media.images.length);
        videos = copied.copiedPaths.slice(media.images.length);
      } catch (e) {
        refused = { why: 'no-review-image', note: `${cardId}: the harness cannot ask Lime to approve the merge: ${(e as Error).message} Fix the image named, then send your done again.` };
      }
    }
    // A refused ask goes back to its worker with the fix; the next done asks again.
    if (refused) {
      if (!returnRefused(this, cardId, refused.note)) return false;
      this.appendLog({ kind: 'boss-hold-refused', id: cardId, cause, why: refused.why, ...(refused.reason ? { reason: refused.reason } : {}) });
      return true;
    }
    const agents = this.registry().agents;
    const worker = approvalWorkerLine(card, cardOwner(card), (id) => agents[id]?.name ?? id);
    const body = approvalAskBody(card, { reason: o.reason, netHigher, action, images, videos, worker });
    // Read again: a visual PASS carried above wrote its own note on the card.
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[], now, body });
    if (!plan.ok || plan.kind !== 'patch') return false;
    if (!this.patchTask(cardId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, bossTriage: undefined, ...(netHigher ? { approvalRequired: true } : {}) })) return false;
    this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause, ...(action ? { head: action.head } : { yesNo: true }) });
    return true;
  }
  if (cause === 'tests-head') {
    // The next worker done at the implement step re-requests review; a lingering hold is all that blocked it.
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, notesAppend: `${cardId}: the held head was a tests-only checkpoint. Implement the step, then send your done; review requests itself.` } });
    const base = plan.ok && plan.kind === 'patch' ? (plan.patch as Partial<Omit<HiveTask, 'id'>>) : {};
    if (!this.patchTask(cardId, { ...base, review: undefined, bossTriage: undefined })) return false;
    this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause });
    return true;
  }
  const branch = typeof (o.source?.branch ?? (card as unknown as { reviewPassed?: { branch?: string } }).reviewPassed?.branch) === 'string' ? String(o.source?.branch ?? (card as unknown as { reviewPassed?: { branch?: string } }).reviewPassed?.branch) : undefined;
  const instruction = rebaseInstruction(cardId, o.reason, branch);
  const author = cardAuthor(card as never);
  const asked = !!author && this.askForFreshDone(cardId, author, { subject: `Rebase and send your done again for ${cardId}`, body: instruction, note: instruction });
  if (!asked && cardOwner(card)) return false;
  if (!asked) {
    // A pool card with no owner goes back to the pool with the instruction in its notes.
    // Card 887: planTaskMessage refuses todo with reviewPassed, so an ownerless pool card requeues whole.
    if (card.assignment === 'pool' && this.requeuePoolCard(cardId, instruction, { bossTriage: undefined, verifying: undefined, ...(author && !card.preferredAssignee ? { preferredAssignee: author } : {}) })) { this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause }); return true; }
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, status: 'todo', notesAppend: instruction } });
    if (!plan.ok || plan.kind !== 'patch') return false;
    if (!this.patchTask(cardId, { ...(plan.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, reviewPassed: undefined, ...(author && !card.preferredAssignee ? { preferredAssignee: author } : {}), verifying: undefined, bossTriage: undefined })) return false;
  }
  this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause });
  return true;
}

/** Startup sweep: legacy holds whose reason says approval, tests-only head or stale branch are routed once. Returns the ids. */
export function sweepBossHolds(this: HiveManager): string[] {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const routed: string[] = [];
  for (const card of ledger) {
    if (!card || card.status === 'done' || !card.bossTriage || typeof card.id !== 'string') continue;
    // Lime already approved this merge: routing the hold would ask him again (resumeApprovedMerges lands it).
    if (liveMergeApproval(card) !== undefined) continue;
    const cls = classifyBossHold(card);
    if (cls === 'boss') continue;
    const reason = typeof card.bossTriage.reason === 'string' ? card.bossTriage.reason : '';
    if (this.routeBossHold(card.id, cls, { reason })) {
      routed.push(card.id);
      this.appendLog({ kind: 'boss-hold-swept', id: card.id, cause: cls });
    }
  }
  return routed;
}

/** The post-compact line for the Boss, naming the cards held for it ('' when none: then nothing is sent). */
export function bossCompactLine(this: HiveManager): string {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  return bossCompactResumeText(cardsHeldForBoss(ledger));
}
