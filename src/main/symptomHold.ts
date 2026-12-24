// Card 930, checkpoint A: a worker's done on a fix card is held (piece symptomCheck, in held-dones.json) until its
// symptom check proves the fix at the current branch head. The worker is mailed once for a check it owes; a git read
// that fails is infra-unknown: held with no worker mail, and the Boss is asked once when the hold ages or the worker
// says it cannot reproduce. The harness records symptomCheckVerified {head} so the close gate can compare heads.
import { resolveDoneCardCached } from './doneCard';
import { isBossMailTarget } from './bossMail';
import { GIT_NO_DIR_STATUS, PIECE_HOLD_NOTE, type HeldDone, type HiveMessage, type HiveTask, type PieceHeldDone } from './hiveTypes';
import { SYMPTOM_CHECK_HOW, isFixCard, reviewedHead, staleShaError, symptomCheckError, type SymptomCheck } from './symptomCheck';
import type { HiveManager } from './hive';
import { GitReadPending } from './asyncGitReads';
import { handedOffWait } from '../shared/settleHandoff';
import { git, patchIds } from './approvedMerge';
import { isCleanRebaseOf } from './cleanRebase';
import { resolveRepoKind, targetBranch } from './harnessFfMerge';

/** How long a symptom hold waits before the Boss is asked about it (once per hold). */
export const SYMPTOM_HOLD_ASK_MS = 4 * 60 * 60 * 1000;

type Verdict = { ok: true; head: string; carriedFrom?: string } | { ok: false; stale: boolean; reason: string };
type Raw = Record<string, unknown>;
/** Held dones the replay sweep just verified at the head: the replayed done passes without a second read (no hold/replay loop). */
const sweptVerified = new WeakMap<HiveManager, Set<string>>();

/** The check judged against the branch head read from git: stale is the worker's, a failed read is infra-unknown. */
function verifyAtHead(hive: HiveManager, card: HiveTask): Verdict {
  const check = card.symptomCheck as SymptomCheck;
  const ready = (card.testsReady ?? {}) as { worktree?: unknown; branch?: unknown };
  const recorded = typeof ready.worktree === 'string' ? ready.worktree : undefined;
  // A removed worktree still has its branch: read the same refs from the repo (they are shared), so the replay needs no Boss turn.
  // The repo comes from config alone: any git read before the two below would start in an earlier pass than they do and never be trusted with them.
  const repo = recorded && hive.store.exists(recorded) ? undefined : repoOf(hive, card)?.repo;
  const worktree = repo && hive.store.exists(repo) ? repo : recorded;
  if (!worktree) return { ok: false, stale: false, reason: `card ${card.id}: no worktree is recorded, so the branch head cannot be read (infra-unknown)` };
  const ref = typeof ready.branch === 'string' ? `refs/heads/${ready.branch}` : 'HEAD';
  // Both reads start in the same pass: a pass trusts only reads begun since the last one, so reads issued one after
  // the other would leapfrog stale forever. The ancestor check reads the ref, not the sha, for the same reason.
  let pending: unknown;
  const read = (args: string[]) => { try { return hive.gitRead(worktree, args); } catch (e) { if (!(e instanceof GitReadPending)) throw e; pending = e; return undefined; } };
  const headRead = read(['rev-parse', ref]);
  const anc = read(['merge-base', '--is-ancestor', check.parentSha, ref]);
  if (pending || !headRead || !anc) throw pending;
  const head = headRead.status === 0 ? headRead.stdout.trim() : undefined;
  if (!head) return { ok: false, stale: false, reason: `card ${card.id}: the branch head could not be read in worktree ${worktree} (infra-unknown)` };
  // 0 is an ancestor, 1 is not; anything else (an unknown sha, a missing dir) is a read error, not worker staleness.
  if (anc.status !== 0 && anc.status !== 1) {
    const why = anc.status === GIT_NO_DIR_STATUS && !hive.store.exists(worktree) ? 'the worktree is missing' : `git merge-base exited ${anc.status}`;
    return { ok: false, stale: false, reason: `card ${card.id}: parentSha ${check.parentSha} could not be checked in worktree ${worktree}: ${why} (infra-unknown)` };
  }
  const stale = staleShaError(check, head, anc.status === 0);
  if (!stale) return { ok: true, head };
  const carry = samePatchCarry(hive, card, worktree, check, head);
  if (carry && 'from' in carry) return { ok: true, head, carriedFrom: carry.from };
  return { ok: false, stale: true, reason: `card ${card.id}: ${stale}${carry ? `; ${carry.unreadable}` : ''}` };
}

/** The card's repo and target branch from config (no git read, so it is safe inside a pending-read pass). */
function repoOf(hive: HiveManager, card: HiveTask): { repo: string; target: string } | undefined {
  const deps = hive.ffRepoDeps();
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  const repo = kind ? deps?.repos?.[kind] : undefined;
  return kind && repo ? { repo, target: targetBranch(kind, deps?.bases) } : undefined;
}

/** Whether head is a rebase of the checked commit with the same ordered patch ids, or a clean one with no hand edit, so the check still proves this change.
 *  parentSha is judged against the checked commit: a rebase rewrites a parent that sits on the branch (red tests first). */
function samePatchCarry(hive: HiveManager, card: HiveTask, repo: string, check: SymptomCheck, head: string, target = repoOf(hive, card)?.target): { from: string } | { unreadable: string } | undefined {
  const checked = check.branchSha.toLowerCase();
  if (head.toLowerCase().startsWith(checked)) return undefined;
  const unreadable = (why: string) => ({ unreadable: `patch ids of ${checked.slice(0, 12)} and the head could not be read to carry the check: ${why}` });
  if (!target) return unreadable('no target branch is configured for the card');
  const found = git(repo, ['rev-parse', '--verify', '--quiet', `${checked}^{commit}`]);
  if (found.status !== 0) return unreadable(`commit ${checked.slice(0, 12)} is not in ${repo}`);
  const from = found.stdout.trim();
  const parent = git(repo, ['merge-base', '--is-ancestor', check.parentSha, from]);
  if (parent.status === 1) return undefined;
  if (parent.status !== 0) return unreadable(parent.stderr.trim() || `git merge-base exited ${parent.status}`);
  // Generated files count here, unlike Lime's approval: the check ran on the built binaries, so a new dll is unchecked code.
  const was = patchIds(repo, `refs/heads/${target}..${from}`, true, true);
  const now = patchIds(repo, `refs/heads/${target}..${head}`, true, true);
  const edited = [from, head].map((h) => mergeAddsCode(repo, `refs/heads/${target}..${h}`));
  if (!was || !now || edited.includes(undefined)) return unreadable('git log or git patch-id failed');
  if (!was.length || was.length !== now.length) return undefined;
  if (was.join() === now.join()) return edited.includes(true) ? undefined : { from };
  // The same patches in another order are a reorder, not a rebase, though the final tree matches.
  if ([...was].sort().join() === [...now].sort().join()) return undefined;
  return isCleanRebaseOf(repo, from, head, `refs/heads/${target}`, git) ? { from } : undefined;
}

/** Patch ids skip merge commits, so a merge in range that differs from git's own merge of its parents (hand edits, a
 *  resolved conflict; an octopus, which git cannot redo) holds code no patch id shows. Undefined when unreadable. */
function mergeAddsCode(repo: string, range: string): boolean | undefined {
  const edits = git(repo, ['log', '--merges', '--remerge-diff', '-p', '--no-color', '--no-ext-diff', '--format=', range]);
  const octopus = git(repo, ['log', '--min-parents=3', '--format=%H', range]);
  if (edits.status !== 0 || octopus.status !== 0) return undefined;
  return !!(edits.stdout.trim() || octopus.stdout.trim());
}

/** The record for a check now proven at head. Every head it was carried to stays covered: review may be at any of them. A
 *  new check clears the record (taskPatch), so all of these belong to the one check. */
function verifiedRecord(prior: HiveTask['symptomCheckVerified'], head: string, carriedFrom = prior?.carriedFrom): NonNullable<HiveTask['symptomCheckVerified']> {
  const heads = prior?.carriedFrom ? [...new Set([...(prior.heads ?? []), prior.head])] : [];
  return { head, at: new Date().toISOString(), ...(carriedFrom ? { carriedFrom } : {}), ...(heads.length ? { heads } : {}) };
}

const carryNote = (from: string, to: string): string => `harness: symptom check carried from ${from.slice(0, 12)} to ${to.slice(0, 12)} (same ordered patch ids or a clean rebase)`;

/** Called on the card patchTask is about to write: a review head that is a same-patch rebase of the checked commit gets the
 *  carry recorded now, while its commits are still off the target, so the close gate (which reads no git) accepts it.
 *  Returns the card note, if a carry was recorded. */
export function carryToReviewedHead(hive: HiveManager, card: HiveTask): string | undefined {
  const passed = card.reviewPassed;
  if (!passed?.head || !passed.repo || !isFixCard(card as unknown as Raw) || symptomCheckError(card.symptomCheck)) return undefined;
  const check = card.symptomCheck as SymptomCheck;
  const v = card.symptomCheckVerified;
  if (v?.carriedFrom && [v.head, v.carriedFrom, ...(v.heads ?? [])].includes(passed.head)) return undefined;
  const carry = samePatchCarry(hive, card, passed.repo, check, passed.head, passed.target || undefined);
  if (!carry || !('from' in carry)) return undefined;
  card.symptomCheckVerified = verifiedRecord(v, passed.head, carry.from);
  return carryNote(carry.from, passed.head);
}

function recordVerified(hive: HiveManager, card: HiveTask, { head, carriedFrom }: { head: string; carriedFrom?: string }): void {
  const at = card.symptomCheckVerified?.head;
  // A check carried to a rebased head stays recorded at the head it ran on: the close gate compares it with the reviewed head.
  if (at === head || (at && at === reviewedHead(card as unknown as Raw) && at.startsWith((card.symptomCheck as SymptomCheck).branchSha.toLowerCase()))) return;
  hive.patchTask(card.id, { symptomCheckVerified: verifiedRecord(card.symptomCheckVerified, head, carriedFrom) } as Partial<Omit<HiveTask, 'id'>>);
  if (carriedFrom) hive.appendCardNote(card.id, carryNote(carriedFrom, head));
}

/** Holds the done under the symptomCheck piece, keeping the first hold's clock and Boss ask when a newer done replaces it. */
function hold(hive: HiveManager, cardId: string, done: HeldDone, extra: Partial<PieceHeldDone>): PieceHeldDone {
  hive.loadPieceHeldDones();
  const prior = hive.pieceHeldDones.get(cardId);
  const kept = prior?.piece === 'symptomCheck' ? { heldAt: prior.heldAt, bossAskedAt: prior.bossAskedAt, unverifiedLogged: prior.unverifiedLogged, mailKey: prior.mailKey } : {};
  hive.holdDoneForPiece(cardId, 'symptomCheck', done);
  const held = hive.pieceHeldDones.get(cardId)!;
  Object.assign(held, { heldAt: new Date().toISOString() }, kept, extra);
  hive.savePieceHeldDones();
  return held;
}

/** The worker is mailed once per distinct reason it can act on (a missing, failing or stale check). */
function tellWorker(hive: HiveManager, cardId: string, held: PieceHeldDone, key: string, body: string): void {
  if (held.mailKey === key) return;
  held.mailKey = key;
  hive.send({ to: held.from, act: 'inform', subject: `Done held on ${cardId}: send a symptom check`, body: `${body}\n${PIECE_HOLD_NOTE}` }, 'harness');
}

const workerReason = (id: string, key: string, missing: boolean): string =>
  `card ${id} fixes a reported defect, so its done is held until a symptom check proves the fix. ${key}${missing ? '' : ` ${SYMPTOM_CHECK_HOW}`}`;

function logUnverified(hive: HiveManager, cardId: string, held: PieceHeldDone, reason: string): void {
  held.reason = reason;
  if (held.unverifiedLogged) return;
  held.unverifiedLogged = true;
  hive.appendLog({ kind: 'symptom-check-unverified', id: cardId, from: held.from, reason });
}

/** Checkpoint A: a worker's done on a fix card with no symptom check valid at the branch head is held. True when held. */
export function refuseDoneWithoutSymptomCheck(this: HiveManager, msg: HiveMessage, partial: Partial<HiveMessage>, writtenAtMs: number, full: string, archived: string): boolean {
  const sender = msg.from;
  const reg = this.registry();
  if (sender === reg.godId || reg.agents[sender]?.isGod || msg.act !== 'done') return false;
  const godId = reg.godId ?? 'god';
  if (typeof msg.to !== 'string' || !isBossMailTarget(msg.to, godId)) return false;
  this.openLedgerBatch();
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], this.ledgerBatch?.tasks ?? [], this.wakeCardsForDone(sender, msg, writtenAtMs));
  const card = r.card as unknown as HiveTask | undefined;
  if (!card || card.status === 'done' || !isFixCard(card as unknown as Raw)) return false;
  const id = String(card.id);
  const done = { from: sender, full, archived };
  if (sweptVerified.get(this)?.delete(full)) return false;
  const replayed = this.pieceReplayedFiles.delete(full);
  const refuse = (reason: string, mailKey?: string, readPending?: boolean): PieceHeldDone => {
    this.appendLog({ kind: 'done-held-symptom-check', from: sender, id, reason });
    this.writeEditReceipt(sender, (partial as { receiptId?: unknown }).receiptId, 'send', null, { ok: false, reason });
    const held = hold(this, id, done, { reason, ...(readPending ? { readPending } : {}) });
    if (mailKey && !replayed) tellWorker(this, id, held, mailKey, reason);
    this.store.rename(full, archived);
    this.savePieceHeldDones();
    return held;
  };
  const bad = symptomCheckError(card.symptomCheck);
  if (bad) { refuse(workerReason(id, bad, card.symptomCheck === undefined), bad); return true; }
  let verdict: Verdict | undefined;
  // A head read still in flight holds the done with no verdict and no mail; the replay sweep reads it.
  if (this.gitPends(writtenAtMs, () => { verdict = verifyAtHead(this, card); })) { refuse(`card ${id}: the branch head read is pending`, undefined, true); return true; }
  const v = verdict as Verdict;
  if (v.ok) { recordVerified(this, card, v); return false; }
  if (v.stale) { refuse(workerReason(id, v.reason, false), v.reason); return true; }
  const held = refuse(v.reason);
  logUnverified(this, id, held, v.reason);
  this.savePieceHeldDones();
  return true;
}

/** Whether a symptomCheck hold can replay: the card is no longer a fix card, or its check is valid at the branch head. */
export function symptomPieceLanded(this: HiveManager, held: PieceHeldDone, card: HiveTask): boolean {
  if (!isFixCard(card as unknown as Raw)) return true;
  const bad = symptomCheckError(card.symptomCheck);
  if (bad) { held.reason = bad; delete held.readPending; tellWorker(this, card.id, held, bad, workerReason(card.id, bad, card.symptomCheck === undefined)); this.savePieceHeldDones(); return false; }
  const v = verifyAtHead(this, card);
  delete held.readPending;
  if (v.ok) {
    recordVerified(this, card, v);
    if (!sweptVerified.has(this)) sweptVerified.set(this, new Set());
    sweptVerified.get(this)!.add(held.full);
    return true;
  }
  if (v.stale) { held.reason = v.reason; tellWorker(this, card.id, held, v.reason, workerReason(card.id, v.reason, false)); } else logUnverified(this, card.id, held, v.reason);
  this.savePieceHeldDones();
  return false;
}

/** Once per hold, the Boss is asked about a symptom hold that has aged or whose worker cannot reproduce the defect.
 *  Returns true when the held record changed. A card sent back (todo) drops the hold. */
export function symptomHoldSweep(this: HiveManager, cardId: string, held: PieceHeldDone, card: HiveTask, now = Date.now()): 'drop' | boolean {
  // Card 919: a card handed off waiting on review is stored todo; its held done still replays when the piece lands.
  if (card.status === 'todo' && !handedOffWait(card as Parameters<typeof handedOffWait>[0])) return 'drop';
  if (held.bossAskedAt) return false;
  const cannot = card.cannotReproduce?.reason;
  const aged = held.heldAt ? now - Date.parse(held.heldAt) >= SYMPTOM_HOLD_ASK_MS : false;
  if (!cannot && !aged) return false;
  const godId = this.registry().godId ?? 'god';
  const body = cannot
    ? `card ${cardId}: ${held.from} says it cannot reproduce the reported defect on the parent, so its done is held with no symptomCheck: "${cannot}". Decide: set bugFix false if it is not a fix, send it back with what to run, or close it yourself.`
    : `card ${cardId}: the done from ${held.from} has been held since ${held.heldAt} waiting on a valid symptomCheck. Last reason: ${held.reason ?? 'no symptomCheck sent'}. Decide: fix the infra, send it back, or set bugFix false if it is not a fix.`;
  this.send({ to: godId, act: 'query', subject: `Symptom-check hold on ${cardId}`, body }, 'harness');
  held.bossAskedAt = new Date(now).toISOString();
  this.appendLog({ kind: 'symptom-hold-boss-asked', id: cardId, from: held.from, why: cannot ? 'cannotReproduce' : 'aged' });
  return true;
}
