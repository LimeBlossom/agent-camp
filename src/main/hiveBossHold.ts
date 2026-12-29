// HiveManager: route a Boss hold to where it can be acted on (cards held for the Boss rot, so only a ruling stays there).
// Each function is a HiveManager method; hive.ts keeps a one-line delegate, so call it as this.name().
import { type BossHoldCause, classifyBossHold, cardsHeldForBoss, isReviewerAskText } from '../shared/bossHold';
import { bossCompactResumeText } from '../shared/hiveNudge';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join, normalize } from 'node:path';
import { costKey } from './askCost';
import type { ApproveAction } from './approvedMerge';
import { type JudgedStill, copyAndEmbedImages, unnamedMedia } from './askMedia';
import { mergeAskOwed, approvalHoldMail, heldWorkerLine, approvalDocument, approvalKey, askNeedsMedia, noReviewImageInstruction, approvalSourceOf, rebaseInstruction, unplayableMediaInstruction, VIDEO_EXT } from './bossHoldRouting';
import { liveMergeApproval } from '../shared/liveApproval';
import { declaresNetHigher, needsLimeApproval } from './harnessFfMerge';
import { canonicalPath } from './harnessFfMergeRepo';
import { cardAuthor, cardOwner } from '../shared/settleHandoff';
import { planTaskMessage } from './taskPatch';
import { mergeAskLook, noVisualVerdictInstruction } from './visualVerdict';
import { isLeftoverMergeAsk, isMergeAskText, retireAsk } from './limeFailedAsk';
import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from './autoUnblockDependents';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

export interface BossHoldRoute { reason: string; source?: Record<string, unknown> }

const MAIL_ID_LENGTH = 16;

interface AskRefusal { why: 'no-visual-verdict' | 'no-review-image'; note: string; reason?: string }

/** The media a merge ask on `card` must show, or why today's rules refuse to post it. Posting and the Camp-start recheck share it. */
function mergeAskMedia(hive: HiveManager, card: HiveTask, raw: Record<string, unknown>, action: ReturnType<typeof approvalSourceOf>): { images: string[]; videos: string[]; judged?: JudgedStill; optional?: boolean } | { refusal: AskRefusal } {
  const look = mergeAskLook(raw, action, hive.root() ?? '');
  // Before the verdict: a converted file changes what there is to judge.
  if (look.unplayable.length) return { refusal: { why: 'no-review-image', note: unplayableMediaInstruction(card.id, look.unplayable) } };
  let judged: JudgedStill | undefined;
  // Cards 650, 688: an ask with something to look at waits for a Snivy PASS at the current resolved branch head.
  if (look.needsPass) {
    const { tip, pass } = hive.visualPassAtHead(card, action);
    if (!pass.ok) return { refusal: { why: 'no-visual-verdict', note: noVisualVerdictInstruction(card.id, tip, pass.reason), reason: pass.reason } };
    judged = { imagePath: pass.verdict.imagePath, question: pass.verdict.question ?? '', addedBy: 'the harness' };
  }
  // Nothing owes a look: attach nothing, so a named image that is unreadable cannot bounce the hold.
  if (!look.attach) return { images: [], videos: [] };
  // What Snivy judged leads the ask, and a copy of it is not listed again.
  const judgedFirst = (paths: string[], video: boolean): string[] => unnamedMedia(judged && VIDEO_EXT.test(judged.imagePath) === video ? [judged.imagePath, ...paths] : paths, new Set());
  const images = judgedFirst(look.images, false);
  const videos = judgedFirst(look.videos, true);
  // A visual or bug-fix ask with nothing to look at is refused: the worker adds review images, then sends done again.
  if (images.length || videos.length) return { images, videos, judged, optional: !look.needsMedia };
  return look.needsMedia ? { refusal: { why: 'no-review-image', note: noReviewImageInstruction(card.id) } } : { images, videos };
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

/** A card released to the pool that holds a branch takes no patch until its branch holder has it again. */
function holderPatch(card: HiveTask): { assignee?: string } {
  const holder = card.assignment === 'pool' && !card.assignee && (card.reviewPassed || card.approveAction) ? cardOwner(card) : '';
  return holder ? { assignee: holder } : {};
}

/** Whether Lime owes this card a yes. An open question owes an answer, not a yes, so it is left out; the answered entries
 *  stay, because a visual verdict that was not an approval still counts. */
export function owesYes(card: HiveTask): boolean {
  const settled = (card.humanQA ?? []).filter((e) => e.a || e.dismissedAt);
  return !!card.approveAction || needsLimeApproval({ ...card, humanQA: settled } as never) || declaresNetHigher(card as never);
}

/** A recorded hold that nobody owes a yes any more: approvalRequired was taken off, or the Boss was mailed and has since
 *  lifted it. Every rerun of a stored hold asks this first. */
export function handoffReleased(card: HiveTask): boolean {
  const rec = card.approvalHandoff;
  if (!rec?.source || owesYes(card)) return false;
  return rec.released === true || (!!rec.key && !rec.deferred && !card.bossTriage && !(card.humanQA ?? []).some((e) => !e.a && !e.dismissedAt));
}

const ASK_WHY = /Why it needs you: ([^\n]+?)\.?(?:\n|$)/;

/** An old reviewer ask on work that needs no yes was never an approval: it is withdrawn and the work goes to the Boss as
 *  held work, unless a live reviewer has the card. False when the withdrawal could not be written. */
function retireReviewerAsk(hive: HiveManager, card: HiveTask, q: string): boolean {
  const now = new Date().toISOString();
  const humanQA = retireAsk(card, q, now, 'Withdrawn at Camp start: the work needs no yes.');
  const reviewed = !!card.review && card.review.by !== 'lime' && hive.validReviewWait(card);
  // The stored cause routes the card as held work even if Camp stops before the next line.
  const review = reviewed ? {} : { review: { requestedAt: now, ...card.review, by: 'lime', handoff: 'no-reviewer' } as HiveTask['review'] };
  if (!hive.patchTask(card.id, { ...holderPatch(card), ...(humanQA ? { humanQA } : {}), ...review })) return false;
  if (!reviewed) hive.routeReviewWait(card.id, { cause: 'no-reviewer', reason: ASK_WHY.exec(q)?.[1] ?? 'no reviewer took it' });
  return true;
}

/** The merge the card's own branch names, read from git: undefined when it names none. */
export function branchMergeOf(hive: HiveManager, card: HiveTask): Record<string, unknown> | undefined {
  const info = hive.reviewMergeInfo(card, card.review?.done);
  return info.repo && info.branch && info.head && info.target ? info : undefined;
}

/** The one place a hold learns what it merges: the first of these that names work the target lacks: what the caller
 *  names, the passed review, the old approve action, the recorded hand-off, the card's branch in git. A merge git cannot
 *  judge is kept. Undefined means the work is a document. */
function mergeOf(hive: HiveManager, card: HiveTask, raw: Record<string, unknown>, hint?: Record<string, unknown>): ApproveAction | undefined {
  // A branch no tree holds names no usable worktree; it is still a merge, with the repo standing in.
  const named = (h?: Record<string, unknown>): ApproveAction | undefined => approvalSourceOf(raw, h) ?? (h?.repo ? approvalSourceOf(raw, { ...h, worktree: h.repo }) : undefined);
  const withWork = (a?: ApproveAction): ApproveAction | undefined => (a && hive.gitAncestor(a.repo, a.head as string, a.target) !== true ? a : undefined);
  const recorded = card.approvalHandoff?.source;
  return withWork(named(hint))
    ?? withWork(named())
    ?? withWork(approvalSourceOf({ ...raw, reviewPassed: undefined }))
    ?? withWork(recorded && recorded.type !== 'document' ? (recorded as unknown as ApproveAction) : undefined)
    ?? withWork(named(branchMergeOf(hive, card)));
}

/** Card 596, at Camp start: every open approval ask the harness wrote is withdrawn. One today's posting rules refuse, or
 *  whose card is already back with its worker, returns to the worker; a reviewer ask on work that needs no yes becomes held
 *  work; the rest are handed to the Boss. Asks Lime answered
 *  or the Boss wrote are never touched. Returns the card ids of the refused ones. */
export function recheckOpenMergeAsks(this: HiveManager): string[] {
  const out: string[] = [];
  for (const { id } of (this.readLedger() ?? []) as HiveTask[]) {
    const read = (): HiveTask | undefined => ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === id);
    const card = read();
    if (!card || card.status === 'done' || isBacklogged(card)) continue;
    for (const ask of (card.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt && e.askedBy === 'harness' && (isMergeAskText(e.q) || isReviewerAskText(id, e.q)))) {
      try {
        if (!isMergeAskText(ask.q) && !owesYes(card)) {
          // An ask that only said no reviewer was live is retired by the review-wait sweep, which waits for one.
          if (ASK_WHY.exec(ask.q)?.[1]?.startsWith('no reviewer available')) continue;
          retireReviewerAsk(this, read() ?? card, ask.q);
          continue;
        }
        const leftover = isLeftoverMergeAsk(card, ask);
        const bound = card.approveAction?.q === ask.q ? card.approveAction : undefined;
        let refusal: { why: string; note: string; reason?: string } | undefined;
        let media: { images: string[]; videos: string[] } | undefined;
        if (leftover) refusal = { why: 'leftover', note: `${id}: the open merge ask was withdrawn because this card was already sent back. Fix what the send-back names, then send your done again.` };
        else {
          // The ask itself is not evidence that the card had an earlier image ask; the media it embeds does count as shown.
          const raw = { ...card, humanQA: (card.humanQA ?? []).filter((e) => e !== ask), brief: `${card.brief ?? ''}\n${ask.q}` } as unknown as Record<string, unknown>;
          const shown = mergeAskMedia(this, card, raw, mergeOf(this, card, raw, bound as unknown as Record<string, unknown> | undefined) ?? bound);
          if ('refusal' in shown) refusal = shown.refusal;
          else media = shown;
        }
        if (refusal) {
          // A leftover ask's card already has its instructions; only one still blocked on the ask has to move.
          const stays = leftover && (card.status !== 'blocked' || isCardBlocked(card, (this.readLedger() ?? []) as HiveTask[]));
          if (!stays && !returnRefused(this, id, refusal.note) && !this.requeuePoolCard(id, refusal.note, { approveAction: undefined })) continue;
        } else if (!this.handApprovalToBoss(id, { reason: "the card needs Lime's approval", source: bound as unknown as Record<string, unknown> | undefined, owed: true, media })) continue;
        const after = read();
        if (!after) continue;
        const humanQA = retireAsk(after, ask.q, new Date().toISOString(), refusal ? 'Withdrawn at Camp start: the posting rules refuse this ask.' : 'Withdrawn at Camp start: the Boss checks the work and asks.');
        const patch: Partial<HiveTask> = {
          ...holderPatch(after),
          ...(humanQA ? { humanQA } : {}),
          ...(after.approveAction?.q === ask.q ? { approveAction: undefined } : {}),
          ...((after.review as { by?: unknown } | undefined)?.by === 'lime' ? { review: undefined } : {})
        };
        if (Object.keys(patch).length) this.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>);
        if (!refusal) continue;
        this.appendLog({ kind: 'merge-ask-withdrawn', id, why: refusal.why, ...(refusal.reason ? { reason: refusal.reason } : {}) });
        out.push(id);
      } catch (e) { console.error(`[merge-ask-recheck] ${id} failed:`, e); }
    }
  }
  return out;
}

export interface ApprovalHandOptions {
  reason: string;
  source?: Record<string, unknown>;
  /** Camp already needs Lime's look, whatever the card's own flags say. */
  owed?: boolean;
  /** The caller mails the Boss about this itself. */
  told?: boolean;
  /** Names the approved merge that did not land, so the failure reaches the Boss once. */
  failed?: string;
  measured?: number;
  /** Media the posting rules already accepted; the rules are not run again. */
  media?: { images: string[]; videos: string[] };
  done?: { from: string; subject: string; body: string };
  /** The review wait the card keeps when an open ask for this head and cost stands in for the mail. */
  wait?: HiveTask['review'];
}

/** Who else has the card, so its hold has to wait: a review that is live or about to open, or an open question. An approval
 *  ask is the hold itself, and so is what the Boss asks once the hold was mailed. A worker needs no check here: a card
 *  its worker takes back loses its record (settleHandoff), so only a done or a verdict starts another hand-off. */
function otherOwner(hive: HiveManager, card: HiveTask): 'review' | 'question' | undefined {
  // A review whose head already passed has given its verdict, even while its card is still open.
  const passed = card.reviewPassed?.head;
  if (hive.reviewOpening === card.id || hive.openReviewCardsOf(card.id).some((rc) => hive.reviewerLive(rc.assignee) && !(passed && rc.reviewOf?.head === passed))) return 'review';
  const asksApproval = (e: { q: string; askedBy?: string }): boolean => e.q === card.approveAction?.q
    || (e.askedBy === 'harness' && (isMergeAskText(e.q) || isReviewerAskText(card.id, e.q)))
    || (!!card.approvalHandoff?.key && hive.isBossActor(e.askedBy));
  return (card.humanQA ?? []).some((e) => !e.a && !e.dismissedAt && !asksApproval(e)) ? 'question' : undefined;
}

/** The merge a stored hand-off still stands for: its own, until the card gains a newer passed review or approval ask than
 *  the ones it was recorded beside. A deferred hand-off is always worked out from what was stored when the hold was made. */
function recordedMerge(card: HiveTask, rec: HiveTask['approvalHandoff']): Record<string, unknown> | undefined {
  if (!rec?.source) return undefined;
  if (!rec.deferred) {
    const pass = card.reviewPassed?.head;
    if (pass && pass !== rec.passed) return undefined; // mergeOf starts from the pass
    const ask = card.approveAction;
    if (ask?.head && ask.head !== rec.asked) return ask as unknown as Record<string, unknown>;
  }
  return rec.source.type === 'document' ? undefined : rec.source;
}

/** Hands one approval hold to the Boss: the hold is written on the card, then one mail is sent for this head (or document)
 *  and cost, then the record notes who got it. Safe to call again: a crash or a failed send is retried by the next call.
 *  While someone else has the card it only stores what the mail will need ('deferred'); rerunHandoff finishes it after.
 *  'refused' when the card went back to its worker; false when the card is not one to hand over or the write failed. */
export function handApprovalToBoss(this: HiveManager, cardId: string, o: ApprovalHandOptions): 'handed' | 'deferred' | 'refused' | false {
  const card = ((this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === cardId);
  if (!card || card.status === 'done' || isBacklogged(card)) return false;
  // A released hold is over: what is held now is a new hold, with a mail of its own.
  const rec = card.approvalHandoff?.released ? { cycle: card.approvalHandoff.cycle + 1 } as NonNullable<HiveTask['approvalHandoff']> : card.approvalHandoff;
  const stored = rec?.deferred ? rec : undefined;
  const hint = o.source ?? recordedMerge(card, rec);
  const raw = card as unknown as Record<string, unknown>;
  const netHigher = declaresNetHigher(raw);
  // Card 467: nothing to approve means no hold.
  if (!o.owed && !rec?.source && !netHigher && !mergeAskOwed(raw, hint)) return false;
  const action = mergeOf(this, card, raw, hint);
  // Review-only art gate (no branch to merge): its verdict goes to the Boss on close, whatever flag is set. A yes Camp
  // already owes, or a hold already stored, still goes to the Boss: nothing else would tell anyone.
  if (!action && !o.owed && !rec?.source && askNeedsMedia(raw) && raw.bugFix !== true) return false;
  const routing = this.routingDone && (!this.routingDone.cardId || this.routingDone.cardId === cardId) ? this.routingDone : undefined;
  // A card that names no author is its done sender's: kept on the record (a released one too), since a rerun has no done in hand.
  const sender = cardAuthor(card) ? undefined : o.done?.from ?? routing?.from ?? rec?.author ?? card.review?.done?.from ?? card.approvalHandoff?.author;
  const author = cardAuthor(card) || sender;
  const doc = action ? undefined : approvalDocument(raw, this.root() ?? '', author ? this.agentDir(author) : undefined, (p) => fs.existsSync(p), (p) => fs.readFileSync(p, 'utf8'));
  const failed = o.failed ?? rec?.failed;
  const measured = o.measured ?? rec?.measured;
  const key = approvalKey(action, doc?.content ?? '', card.tokens, failed);
  const seat = this.registry().godId ?? undefined;
  const cycle = rec?.cycle ?? 0;
  const source = (action ?? { type: 'document', paths: doc?.paths ?? [] }) as unknown as Record<string, unknown>;
  const bound = card.approveAction;
  const record = { source, assignee: cardOwner(card) || undefined, cycle, reason: stored?.reason ?? o.reason, ...(card.reviewPassed?.head ? { passed: card.reviewPassed.head } : {}), ...(bound?.head ? { asked: bound.head } : {}), ...(failed ? { failed } : {}), ...(measured ? { measured } : {}), ...(sender ? { author: sender } : {}) };
  const open = (card.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt && e.askedBy !== 'harness');
  // A card released to the pool that holds a branch takes no patch until its branch holder has it again.
  const held = holderPatch(card);
  const owner = otherOwner(this, card);
  if (owner) {
    // The answer is what reruns this, so the card waits on it, whichever caller got here.
    const wait = owner === 'question' && card.review?.by !== 'lime'
      ? { review: { by: 'lime', requestedAt: new Date().toISOString(), ...(action ? { head: action.head } : {}), ...(card.review?.done ? { done: card.review.done } : {}) } } : {};
    const mailed = rec?.key ? { key: rec.key, to: rec.to, listedAt: rec.listedAt } : {};
    const facts = JSON.parse(JSON.stringify({ ...record, reason: o.reason, ...mailed, deferred: true })) as HiveTask['approvalHandoff'];
    // The router asks on every pass, so an unchanged wait writes nothing.
    const known = (rec ?? {}) as Record<string, unknown>;
    const same = Object.keys({ ...known, ...facts }).every((k) => JSON.stringify(known[k]) === JSON.stringify((facts as unknown as Record<string, unknown>)[k]));
    if (same && !Object.keys({ ...held, ...wait }).length) return 'deferred';
    return this.patchTask(cardId, { ...held, ...wait, approvalHandoff: facts }) ? 'deferred' : false;
  }
  const cover = action && bound && open.find((e) => e.q === bound.q
    && bound.head === action.head && bound.branch === action.branch && bound.target === action.target
    && costKey(bound.tokensAtAsk as never) === costKey(card.tokens));
  if (cover) {
    // The open ask stands in for the mail. A worker's ask is not recorded as mailed: if Lime declines it, the Boss still hears.
    const told = seat && this.isBossActor(cover.askedBy) ? { key, to: seat, ...(rec?.key === key && rec.listedAt ? { listedAt: rec.listedAt } : {}) } : {};
    return this.patchTask(cardId, { ...held, approvalHandoff: { ...record, ...told }, review: o.wait }) ? 'handed' : false;
  }
  const hold = {
    ...held,
    review: undefined,
    bossTriage: { at: card.bossTriage?.at ?? new Date().toISOString(), reason: record.reason, waitingOn: 'boss' as const },
    // Card 3390: a handed-off done leaves doing.
    ...(card.status === 'doing' ? { status: 'todo' as const } : {}),
    ...(netHigher && card.approvalRequired !== true ? { approvalRequired: true } : {})
  };
  if (rec?.source && rec.key === key && rec.to === seat) {
    if ((!card.bossTriage && !open.length) || card.review || stored) {
      this.patchTask(cardId, { ...(open.length ? { review: undefined } : hold), ...(stored ? { approvalHandoff: { ...rec, deferred: undefined } } : {}) });
    }
    return 'handed';
  }
  let media: { images: string[]; videos: string[]; leftOut?: string[] } = o.media ?? { images: [], videos: [] };
  // A merge Lime already answered (`failed`) is not judged again.
  if (!o.media && !failed) {
    const shown = mergeAskMedia(this, card, raw, action);
    let refused = 'refusal' in shown ? shown.refusal : undefined;
    if ('images' in shown && (shown.images.length || shown.videos.length)) {
      // Same checks ask_lime runs: size, no upscaled capture; the copies land where Lime's views serve media. As there, an
      // unreadable image only the card names is left out, and the judged one still refuses.
      try {
        const isJudged = (p: string): boolean => !!shown.judged && p === normalize(shown.judged.imagePath);
        const copied = copyAndEmbedImages({ hiveRoot: this.root() ?? '', agentId: 'harness', questionMd: '', images: shown.images.filter(isJudged), cardImages: shown.images.filter((p) => !isJudged(p)), videos: shown.videos, refuseUnreadable: true, judged: shown.judged });
        if (!copied.copiedPaths.length && !shown.optional) throw new Error(copied.leftOut.join(' '));
        media = { images: copied.copiedPaths.filter((p) => !VIDEO_EXT.test(p)), videos: copied.copiedPaths.filter((p) => VIDEO_EXT.test(p)), leftOut: copied.leftOut };
      } catch (e) {
        refused = { why: 'no-review-image', note: `${cardId}: the harness cannot hand the merge to the Boss: ${(e as Error).message} Fix the image named, then send your done again.` };
      }
    }
    // A refused hand-off goes back to its worker with the fix; the next done routes it again.
    if (refused) {
      if (!returnRefused(this, cardId, refused.note)) return false;
      if (rec?.source) this.patchTask(cardId, { approvalHandoff: { cycle: cycle + 1 } });
      this.appendLog({ kind: 'boss-hold-refused', id: cardId, cause: 'approval', why: refused.why, ...(refused.reason ? { reason: refused.reason } : {}) });
      return 'refused';
    }
  }
  if (!this.patchTask(cardId, { ...hold, approvalHandoff: record })) return false;
  if (!seat) return 'handed';
  const id = `approval-hold-${createHash('sha1').update(`${cardId}|${key}|${seat}|${cycle}`).digest('hex').slice(0, MAIL_ID_LENGTH)}`;
  const inbox = join(this.agentDir(seat), 'inbox');
  const delivered = (): boolean => this.store.exists(join(inbox, `${id}.json`)) || this.store.exists(join(inbox, '.done', `${id}.json`));
  // The Boss was told of the answer, not of a hold still deferred with no mail of its own: that one is mailed here.
  const told = o.told && !(stored && !stored.key);
  if (!told && !delivered()) {
    // The done being routed, else the one already held on the card: it rides in this mail and is not sent on its own.
    const done = o.done ?? routing ?? card.review?.done;
    const repos = Object.values(this.ffRepoDeps()?.repos ?? {}).filter(Boolean).map((r) => canonicalPath(r as string));
    const mail = approvalHoldMail(raw as never, {
      done: done ? { from: done.from, subject: done.subject ?? '', body: [done.body, routing?.heldNote].filter(Boolean).join('\n\n') } : undefined,
      reason: record.reason, action: action && repos.includes(canonicalPath(action.worktree)) ? { ...action, worktree: undefined } : action, document: doc, images: media.images, videos: media.videos, leftOut: media.leftOut, measured,
      worker: heldWorkerLine(card, cardAuthor(card), (a) => this.registry().agents[a]?.name ?? a),
      openAsks: open.map((e) => ({ q: e.q, ...(bound?.q === e.q ? { head: bound.head } : {}) }))
    });
    try { this.send({ id, to: seat, act: 'inform', bossKind: 'approval-hold', cardId, ...mail }, 'harness'); }
    catch (e) { console.error(`[boss-hold] ${cardId}: the approval mail failed:`, e); }
    if (!delivered()) return 'handed';
    this.lastApprovalMail = { cardId, body: mail.body };
    if (routing) routing.inApprovalMail = true;
  }
  this.patchTask(cardId, { approvalHandoff: { ...record, key, to: seat } });
  this.appendLog({ kind: 'boss-hold-routed', id: cardId, cause: 'approval', route: 'boss', to: seat, ...(action ? { head: action.head } : { document: true }) });
  return 'handed';
}

/** Runs a stored hand-off again after the head, the cost or the card's owner changed. Nothing stored, or a released hold,
 *  means nothing owed. */
export function rerunHandoff(this: HiveManager, cardId: string): ReturnType<typeof handApprovalToBoss> {
  const card = ((this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[]).find((t) => !!t && t.id === cardId);
  const rec = card?.approvalHandoff;
  if (!card || !rec?.source || handoffReleased(card)) return false;
  const wait = card.review?.by === 'lime' ? card.review : undefined;
  return this.handApprovalToBoss(cardId, { wait, source: rec.released ? rec.source : undefined, reason: rec.reason ?? card.bossTriage?.reason ?? "the card needs Lime's approval" });
}

/** Sends one held card where it can be acted on. True when routed (the caller skips the Boss hold and mail); false leaves the hold to the caller. */
export function routeBossHold(this: HiveManager, cardId: string, cause: BossHoldCause, o: BossHoldRoute): boolean {
  if (cause === 'approval') return this.handApprovalToBoss(cardId, { reason: o.reason, source: o.source }) !== false;
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  if (!card || card.status === 'done') return false;
  const now = new Date().toISOString();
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
  const mailedAs = (id: string): string => {
    const rec = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === id)?.approvalHandoff;
    return `${rec?.key ?? ''}>${rec?.to ?? ''}`;
  };
  for (const card of ledger) {
    if (!card || card.status === 'done' || isBacklogged(card) || typeof card.id !== 'string') continue;
    // Lime already approved this merge: routing the hold would ask them again (resumeApprovedMerges lands it).
    if (liveMergeApproval(card) !== undefined) continue;
    const rec = card.approvalHandoff;
    const reason = typeof card.bossTriage?.reason === 'string' ? card.bossTriage.reason : '';
    if (rec?.source) {
      // A card in review is not waiting on this hand-off. A wait on the merge ask itself is: its head or cost may have moved.
      if (card.review && (card.review.by !== 'lime' || rec.deferred)) continue;
      // A mailed hold somebody has since lifted stays lifted: the next done holds it again.
      if (rec.key && !card.bossTriage && !(card.humanQA ?? []).some((e) => !e.a && !e.dismissedAt)) continue;
      const before = mailedAs(card.id);
      if (this.rerunHandoff(card.id) && mailedAs(card.id) !== before) routed.push(card.id);
      continue;
    }
    // Work held for the Boss says so on the hold: its reason text never moves it.
    if (!card.bossTriage || card.bossTriage.waitingOn === 'boss') continue;
    const cls = classifyBossHold(card);
    if (cls === 'boss') continue;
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
  const records = new Map(ledger.map((t) => [t?.id, t?.approvalHandoff]));
  // A hold the Boss was mailed is listed once, not again on every compaction.
  const holds = cardsHeldForBoss(ledger).filter((id) => !records.get(id)?.listedAt);
  for (const id of holds) {
    const rec = records.get(id);
    if (rec?.key) this.patchTask(id, { approvalHandoff: { ...rec, listedAt: new Date().toISOString() } });
  }
  return bossCompactResumeText(holds);
}
