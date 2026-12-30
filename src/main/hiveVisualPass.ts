// HiveManager: a card's visual PASS (recording or voiding it, carrying it over a rebase, judging it at the branch tip).
// Split from hiveTaskMessages.ts (card 4500 line ceiling); the class keeps a one-line delegate, so call each as this.name().
// hiveTaskMessages.ts re-exports applyVisualVerdictMessage and voidVisualVerdict, so the class keeps its delegates there.
import { statSync } from 'node:fs';
import { imageReadabilityError } from './askImageReadability';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import { joinNote } from './taskPatch';
import {
  type VisualCarry,
  type VisualMergeSource,
  type VisualPass,
  carriedPassNote,
  hasValidVisualPass,
  resolveBranchTipSha,
  visualVerdictOf,
  visualVerdictsOf,
  VISUAL_VERDICT_ACT,
  type VisualVerdict,
  type VisualVerdictVoidCause,
  commitTimestampMs,
  isVisualReviewerRole,
  sha256File,
  visualVerdictRequest,
  depictsObject,
  sameTreeCommitMs,
  lastDrawnCommit,
  type VisualImage,
  type VisualBlindHeard,
  blindAnswersPass,
  blindHeardOf,
  blindVotes,
  verdictPatch,
  quotedAnswers,
  type VisualVerdictRequest
} from './visualVerdict';
import { visualSourceForCard } from './visualSource';
import { runBlindNamings } from './visualBlind';
import { runHelperCommand } from './cardExploration';
import { isSameImage } from './sameImage';
import { withdrawSentBackImageAsks } from './sentBackAsk';

/** Move a carried PASS to the rebased head: the verdict names the new head, and the card notes and the log say it was carried.
 *  No-op unless the card still holds the PASS judged at `carry.from`. */
export function recordCarriedVisualPass(this: HiveManager, cardId: string, carry: VisualCarry): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  const prior = visualVerdictOf(card);
  if (!card || prior?.verdict !== 'PASS' || prior.head !== carry.from) return false;
  const notes = (card as { notes?: unknown }).notes;
  // The blind naming is bound to the head it judged: it moves with the PASS or the moved PASS would not hold.
  const blind = prior.blind ? { blind: { ...prior.blind, head: carry.to } } : {};
  const patch = { visualVerdict: { ...prior, ...blind, head: carry.to }, notes: joinNote(notes, carriedPassNote(carry)) ?? notes, gateLookOwed: undefined };
  if (!this.patchTask(cardId, patch as Partial<Omit<HiveTask, 'id'>>)) return false;
  this.appendLog({ kind: 'visual-verdict-carried', id: cardId, from: carry.from, to: carry.to });
  return true;
}

/** Judge `card`'s visual PASS at its live branch tip and record what that means: a PASS carried by a rebase moves to the tip,
 *  and any other verdict for an earlier head is voided with cause head-moved. When git cannot resolve the tip, the verdict is
 *  kept, the tip is null and the pass is refused (fail-closed). */
export function visualPassAtHead(this: HiveManager, card: HiveTask, source?: VisualMergeSource): { tip: string | null; pass: VisualPass } {
  const src = visualSourceForCard(this, card, source);
  const repo = src?.repo ?? src?.worktree ?? '';
  const branch = src?.branch ?? '';
  const tip = repo && branch ? resolveBranchTipSha(repo, branch) : null;
  const pass = hasValidVisualPass(card as unknown as Record<string, unknown>, tip, src);
  const prior = visualVerdictOf(card);
  if (pass.ok && pass.carried) this.recordCarriedVisualPass(card.id, pass.carried);
  else if (!pass.ok && tip && prior && prior.head !== tip) {
    this.voidVisualVerdict(card.id, 'head-moved', { oldHead: prior.head, newHead: tip, reason: pass.reason });
    // Only the base moved under the judged picture: the capture limit owes one look, if the merge gate made this head.
    if (pass.sharedBase) this.patchTask(card.id, { gateLookOwed: { judged: prior.head, head: tip } } as Partial<Omit<HiveTask, 'id'>>);
  }
  return { tip, pass };
}

/** Clear card.visualVerdict and log a visual-verdict-voided row with cause; false when no verdict exists. A reviewer's
 *  send-back also takes down the asks showing the card's passed pictures, which outlast that field. */
export function voidVisualVerdict(this: HiveManager, cardId: string, cause: VisualVerdictVoidCause, detail?: Record<string, unknown>): boolean {
  const ledger = (this.ledgerBatch?.tasks ?? this.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((t) => !!t && t.id === cardId);
  const prior = visualVerdictOf(card);
  if (!card) return false;
  const verdicts = visualVerdictsOf(card);
  if (prior) {
    if (!this.patchTask(cardId, { visualVerdict: undefined })) return false;
    this.appendLog({ kind: 'visual-verdict-voided', id: cardId, cause, prior, ...(detail ?? {}) });
  }
  if (cause === 'reviewer-send-back') withdrawSentBackImageAsks.call(this, cardId, verdicts, String(detail?.from));
  return !!prior;
}

/** The earliest capture time a still may have, and what an older one is refused for. */
type CaptureBound = { ms: number; since: string };

/** The card and branch tip a visual verdict may be recorded on, or why not. */
function visualVerdictTarget(hive: HiveManager, check: VisualVerdictRequest): { error: string } | { card: HiveTask; tip: string; bound: CaptureBound } {
  const ledger = (hive.readLedger() ?? []) as HiveTask[];
  const card = ledger.find((c) => c?.id === check.id);
  if (!card) return { error: `no live card ${check.id}` };
  if (card.status === 'done') return { error: `card ${check.id} is already done` };
  const src = visualSourceForCard(hive, card);
  const repo = src?.repo ?? src?.worktree ?? '';
  const branch = src?.branch ?? '';
  const tip = repo && branch ? resolveBranchTipSha(repo, branch) : null;
  if (!tip) return { error: `could not resolve branch head for ${check.id} (${branch || 'no branch'} in ${repo || 'no repo'})` };
  if (!tip.startsWith(check.head)) return { error: `head ${check.head.slice(0, 8)} does not match current branch tip ${tip.slice(0, 8)}` };
  const headMs = commitTimestampMs(repo, tip);
  if (headMs === null) return { error: `could not read commit timestamp for ${tip.slice(0, 8)} in ${repo}` };
  // Commits that draw nothing (tests, docs, rules, built outputs) leave a still showing the same picture: the last drawn change bounds.
  const drawn = lastDrawnCommit(repo, tip);
  if (drawn === null) return { error: `could not read the last drawn change under ${tip.slice(0, 8)} in ${repo}` };
  const last = drawn === 'none' ? { sha: tip, ms: headMs, since: `head commit ${tip.slice(0, 8)}` }
    : { ...drawn, since: `${drawn.sha.slice(0, 8)}, which changed ${drawn.file}` };
  // A commit remade with the same tree (e.g. a tests commit split out) shows the same files: the earliest such commit bounds
  // the capture. Asked of the drawn commit (amended under a later test commit) and of the tip (split into drawn and test).
  const remade = [last.sha, tip].map((sha) => sameTreeCommitMs(repo, branch, sha, undefined, src?.target));
  const ms = Math.min(last.ms, ...remade.filter((t): t is number => t !== null));
  return { card, tip, bound: { ms, since: last.since } };
}

/** Hash an image the reviewer named. `notBefore` refuses a capture older than the drawn files it shows. */
function visualImage(imagePath: string, notBefore?: CaptureBound): { error: string } | VisualImage {
  let mtimeMs: number;
  try {
    const st = statSync(imagePath);
    if (!st.isFile()) return { error: `imagePath ${imagePath} is not a file` };
    mtimeMs = st.mtimeMs;
  } catch {
    return { error: `imagePath ${imagePath} cannot be read` };
  }
  if (notBefore !== undefined && mtimeMs < notBefore.ms) {
    return { error: `image predates ${notBefore.since} (image mtime ${new Date(mtimeMs).toISOString()} < commit ${new Date(notBefore.ms).toISOString()})` };
  }
  const imageSha256 = sha256File(imagePath);
  return imageSha256 ? { imagePath, imageSha256 } : { error: `failed to hash image ${imagePath}` };
}

/** Harness-owned visual verdict recording (card 650): validates visual-reviewer role, open card, exact current
 *  branch tip, image mtime >= the last drawn commit (fail-closed on git/stat error), and stores SHA-256 on the card.
 *  A PASS on art that depicts a thing also runs the blind naming (card 582), so it settles later: the returned promise. */
export function applyVisualVerdictMessage(this: HiveManager, sender: string, body: unknown, receiptId?: unknown): Promise<void> | void {
  const check = visualVerdictRequest(body);
  const id = check.ok ? check.id : undefined;
  const settle = (error: string | undefined, stored?: VisualVerdict): void => {
    const awaited = this.writeEditReceipt(sender, receiptId, VISUAL_VERDICT_ACT, body, error ? { ok: false, reason: error, id } : { ok: true, id, note: `visual verdict ${stored?.verdict} recorded` });
    this.appendLog({ kind: VISUAL_VERDICT_ACT, from: sender, ok: !error, ...(id ? { id } : {}), ...(error ? { reason: error } : { verdict: stored?.verdict, head: stored?.head, imageSha256: stored?.imageSha256 }) });
    if (error && !awaited) {
      try { this.deliver(this.normalize({ to: sender, act: 'inform', subject: `${VISUAL_VERDICT_ACT} refused: ${error}`, body: error, requires_reply: false }, 'harness'), sender); } catch { /* sender folder gone */ }
    }
  };
  if (!check.ok) return settle(check.error);
  if (!isVisualReviewerRole(this.registry().agents[sender]?.role)) return settle('only a visual reviewer (e.g. Snivy) may record visual verdicts');
  const target = visualVerdictTarget(this, check);
  if ('error' in target) return settle(target.error);
  const { card, tip, bound } = target;
  const still = visualImage(check.imagePath, bound);
  if ('error' in still) return settle(still.error);
  // A PASS must rest on an image Lime's ask will read: the same check ask_lime runs, with its size-test exemption. A FAIL never reaches Lime.
  if (check.verdict === 'PASS') { const unreadable = imageReadabilityError(check.imagePath, check.question); if (unreadable) return settle(unreadable); }
  const object = depictsObject(check.depicts);
  const prior = visualVerdictOf(card);
  const stored: VisualVerdict = {
    verdict: check.verdict, by: sender, head: tip, ...still, at: new Date().toISOString(), question: check.question,
    depicts: check.depicts, ...(check.comparison ? { comparison: check.comparison } : {}),
    ...earlierDepictsOf(card, check.depicts)
  };
  const save = (v: VisualVerdict): string | undefined => (this.patchTask(check.id, verdictPatch(this.readLedger() ?? [], check.id, v)) ? undefined : `card ${check.id} could not be saved`);
  if (object) {
    const reference = visualImage(check.referenceImagePath);
    if ('error' in reference) return settle(reference.error);
    if (reference.imageSha256 === still.imageSha256) return settle('the reference must be a different image from the judged one: a real photo or the approved concept');
    stored.reference = reference;
  }
  if (!object || check.verdict === 'FAIL') return settle(save(stored), stored);

  const small = visualImage(check.blindImagePath, bound);
  if ('error' in small) return settle(small.error);
  if (small.imageSha256 === still.imageSha256) return settle('the blind image must be a different image from the judged one: the judged still can carry the title and labels');
  if (small.imageSha256 === stored.reference?.imageSha256) return settle('the reference must be a different image from the blind one');
  const copy = isSameImage(still.imagePath, small.imagePath);
  if (copy === null) return settle('imagePath and blindImagePath must both be 8-bit PNG files, so the blind image can be checked against the judged one');
  if (copy) return settle('the blind image must be a different image from the judged one, not a resized, stretched or re-saved copy of it: capture the thing alone');
  return hearBlind.call(this, check.id, card, small).then((heard) => {
    const now = visualVerdictTarget(this, check);
    if ('error' in now) return settle(now.error);
    if (now.tip !== tip) return settle(`head moved to ${now.tip.slice(0, 8)} during the blind naming`);
    const depicts = heard.depicts.includes(check.depicts) ? heard.depicts : [...heard.depicts, check.depicts];
    if (depicts !== heard.depicts && !saveHeard.call(this, check.id, { ...heard, depicts })) return settle(`card ${check.id} could not be saved`);
    const match = blindAnswersPass(check.depicts, heard.answers, heard.need);
    const judged: VisualVerdict = {
      ...stored, ...earlierDepictsOf(now.card, check.depicts), verdict: match ? 'PASS' : 'FAIL',
      blind: { ...small, answers: heard.answers, need: heard.need, head: tip, at: heard.at, model: heard.model }
    };
    const unsaved = save(judged);
    if (unsaved || match) return settle(unsaved, judged);
    settle(`blind naming ${quotedAnswers(heard.answers)} does not match ${check.depicts} (${heard.need} of ${heard.answers.length} must): recorded FAIL; change the art to be asked again`);
  }).catch((e: unknown) => settle(`blind naming could not run: ${e instanceof Error ? e.message : String(e)}`));
}

function earlierDepictsOf(card: unknown, depicts: string): { earlierDepicts?: string[] } {
  const earlier = [...new Set(blindHeardOf(card).flatMap((h) => h.depicts))].filter((d) => d !== depicts);
  return earlier.length ? { earlierDepicts: earlier } : {};
}

function saveHeard(this: HiveManager, cardId: string, heard: VisualBlindHeard): boolean {
  const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t.id === cardId);
  const others = blindHeardOf(card).filter((h) => h.imageSha256 !== heard.imageSha256);
  return !!this.patchTask(cardId, { blindHeard: [...others, heard] });
}

/** The stored answers for this image, else one set of fresh sessions, shared with any request already waiting on them. */
function hearBlind(this: HiveManager, cardId: string, card: HiveTask, image: VisualImage): Promise<VisualBlindHeard> {
  const known = blindHeardOf(card).find((h) => h.imageSha256 === image.imageSha256);
  if (known) return Promise.resolve(known);
  const key = `${cardId}:${image.imageSha256}`;
  const running = this.blindInFlight.get(key);
  if (running) return running;
  const { count, need } = blindVotes(this.blindVotesConfig());
  const hearing = runBlindNamings(image.imagePath, this.blindRun ?? runHelperCommand, count).then(({ answers, model, usages }) => {
    answers.forEach((answer, i) => this.appendLog({ kind: 'visual-blind', id: cardId, answer, imageSha256: image.imageSha256, ...(usages[i] ? { usage: usages[i] } : {}) }));
    const heard: VisualBlindHeard = { ...image, answers, need, at: new Date().toISOString(), model, depicts: [] };
    if (!saveHeard.call(this, cardId, heard)) throw new Error(`card ${cardId} could not be saved`);
    return heard;
  }).finally(() => this.blindInFlight.delete(key));
  this.blindInFlight.set(key, hearing);
  return hearing;
}
