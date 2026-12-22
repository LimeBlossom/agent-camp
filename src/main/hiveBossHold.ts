// HiveManager: route a Boss hold to where it can be acted on (cards held for the Boss rot, so only a ruling stays there).
// Each function is a HiveManager method; hive.ts keeps a one-line delegate, so call it as this.name().
import { type BossHoldCause, classifyBossHold, openBossHolds, bossHoldsSection as holdsSectionText } from '../shared/bossHold';
import * as fs from 'node:fs';
import { copyAndEmbedImages } from './campTools';
import { mergeAskOwed, approvalAskBody, approvalReviewMedia, askNeedsMedia, noReviewImageInstruction, approvalSourceOf, rebaseInstruction } from './bossHoldRouting';
import { hasOpenAsk } from '../shared/openAsk';
import { declaresNetHigher } from './harnessFfMerge';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { planTaskMessage } from './taskPatch';
import { cardNeedsVisualVerdict, hasValidVisualPass, noVisualVerdictInstruction } from './visualVerdict';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export interface BossHoldRoute { reason: string; source?: Record<string, unknown> }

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
    let judgedImage: string | undefined;
    // Card 650: visual cards require a valid Snivy PASS at the current resolved branch head before asking Lime.
    if (cardNeedsVisualVerdict(raw, action)) {
      const tip = this.syncVisualVerdictHead(card, action);
      const fresh = ((this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === cardId) ?? card;
      const pass = hasValidVisualPass(fresh as unknown as Record<string, unknown>, tip);
      if (!pass.ok) {
        const note = noVisualVerdictInstruction(cardId, tip, pass.reason);
        const noted = JSON.stringify((fresh as { notes?: unknown }).notes ?? '').includes(JSON.stringify(note).slice(1, -1));
        if (cardOwner(fresh)) { if (!this.cardMove(cardId, note, { bossTriage: undefined })) return false; }
        else if (noted) { if (!this.patchTask(cardId, { review: undefined, bossTriage: undefined })) return false; }
        else {
          const np = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, notesAppend: note } });
          if (!np.ok || np.kind !== 'patch' || !this.patchTask(cardId, { ...(np.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, bossTriage: undefined })) return false;
        }
        this.appendLog({ kind: 'boss-hold-refused', id: cardId, cause, why: 'no-visual-verdict', reason: pass.reason });
        return true;
      }
      judgedImage = pass.verdict.imagePath;
    }
    if (askNeedsMedia(raw) || judgedImage) {
      const hiveRoot = this.root() ?? '';
      const media = approvalReviewMedia(raw as never, hiveRoot, (p) => fs.existsSync(p));
      const allImages = judgedImage ? [judgedImage, ...media.images.filter((p) => p !== judgedImage)] : media.images;
      let problem = allImages.length || media.videos.length ? '' : noReviewImageInstruction(cardId);
      if (!problem) {
        // Same checks ask_lime runs: size, no upscaled capture; the copies land where Lime's views serve media.
        try {
          const copied = copyAndEmbedImages({ hiveRoot, agentId: 'harness', questionMd: '', images: allImages, videos: media.videos, refuseUnreadable: true });
          images = copied.copiedPaths.slice(0, allImages.length);
          videos = copied.copiedPaths.slice(allImages.length);
        } catch (e) {
          problem = `${cardId}: the harness cannot ask Lime to approve the merge: ${(e as Error).message} Fix the image named, then send your done again.`;
        }
      }
      // A visual or bug-fix ask with nothing to look at is refused: the worker adds review images, then sends done again.
      if (problem) {
        const note = problem;
        // Re-refused with the instruction already on the card: do not stack the same note again.
        const noted = JSON.stringify((card as { notes?: unknown }).notes ?? '').includes(JSON.stringify(note).slice(1, -1));
        if (cardOwner(card)) { if (!this.cardMove(cardId, note, { bossTriage: undefined })) return false; }
        else if (noted) { if (!this.patchTask(cardId, { review: undefined, bossTriage: undefined })) return false; }
        else {
          const np = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body: { id: cardId, notesAppend: note } });
          if (!np.ok || np.kind !== 'patch' || !this.patchTask(cardId, { ...(np.patch as Partial<Omit<HiveTask, 'id'>>), review: undefined, bossTriage: undefined })) return false;
        }
        this.appendLog({ kind: 'boss-hold-refused', id: cardId, cause, why: 'no-review-image' });
        return true;
      }
    }
    const body = approvalAskBody(card, { reason: o.reason, netHigher, action, images, videos });
    const plan = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now, body });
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
  if (cardOwner(card)) {
    if (!this.cardMove(cardId, instruction, { bossTriage: undefined })) return false;
  } else {
    // A pool card with no owner goes back to the pool with the instruction in its notes.
    const author = cardAuthor(card as never);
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

/** The post-compact list of cards still held for the Boss, oldest first ('' when none). */
export function bossHoldsSection(this: HiveManager): string {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  return holdsSectionText(openBossHolds(ledger), Date.now());
}
