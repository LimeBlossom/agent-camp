// A card's proposed ~/.claude change through the done, the review and the close (claudeProposal.ts does the git).
import { join } from 'node:path';
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask } from './hiveTypes';
import { claudeChangeShapeError, claudeWritable, dropClaudeRef, dropClaudeRefs, landClaudeChange, proposeClaudeChange, type ClaudeChange, type ClaudeChangeArg, type ClaudePlan, type ClaudeWritable } from './claudeProposal';
import { resolveDoneCardCached } from './doneCard';
import { sendBackMark } from './sentBackWork';
import { hiveScratchRoot } from './workspacePaths';
import { applyingAsk, claudeHeadOf, claudeOpen, declineRefusal, endedRefs, limeChangeOpen } from './claudeCardState';
import { previewChange, repoWorkError } from './claudeConfigApply';
import { isClaudeConfigFence } from './claudeConfigFence';
import { outsideFence } from './mergeFence';

/** Proposals and landings both write the live repo, so they run one at a time. */
let queue: Promise<void> = Promise.resolve();

interface Proposal { cardId: string; settled?: { change: ClaudeChange } | { error: string } }
const proposals = new WeakMap<HiveManager, Map<string, Proposal>>();
const reported = new Set<string>();

const mailBoss = (hive: HiveManager, subject: string, body: string): void => {
  hive.send({ to: hive.bossId(), act: 'inform', subject, body, requires_reply: false }, 'harness');
};

/** The open folders; the Boss hears of each refused setting entry once per app run. */
function openDirs(hive: HiveManager, configDir: string): string[] {
  const { dirs, refused }: ClaudeWritable = claudeWritable(configDir, hive.claudeWritableSetting());
  for (const { entry, why } of refused) {
    const line = `${entry}: ${why}`;
    if (reported.has(line)) continue;
    reported.add(line);
    mailBoss(hive, `claudeWritableDirs entry refused: ${entry}`, `config.json claudeWritableDirs: ${line}. Workers cannot propose changes there.`);
  }
  return dirs;
}

/** Why a built change cannot go to its reviewer, before any commit is kept. */
function planError(hive: HiveManager, configDir: string, cardId: string, plan: ClaudePlan, byDefault: boolean, msg: HiveMessage): string | null {
  const card = hive.cardRecord(cardId) as HiveTask | null;
  if (!card) return `${cardId} is not on the board`;
  const { fence } = card as { fence?: unknown };
  if (isClaudeConfigFence(fence)) {
    const outside = outsideFence(configDir, fence as string[], plan.files.map((f) => f.path));
    if (outside.length) return `${outside.join(', ')} is outside the card's fence`;
  }
  const declined = declineRefusal(card, plan.files, byDefault);
  if (declined || plan.route === 'review') return declined;
  const branch = hive.cardRepoBranch(card, msg);
  if (branch) return repoWorkError(branch);
  const shown = previewChange(configDir, plan.base, plan.tree);
  return shown.ok ? null : shown.error;
}

/** A done on a card whose change for Lime is still open, and which brings no new one: why it cannot be taken, or null. */
function openChangeError(hive: HiveManager, card: HiveTask, msg: HiveMessage): string | null {
  const failed = card.claudeChange?.failed;
  if (failed) return `the card's ~/.claude change was not applied (${failed}) and this done does not carry it. Send the files again, or claudeChange with paths [] to withdraw it`;
  const branch = hive.cardRepoBranch(card, msg);
  if (branch) return repoWorkError(branch);
  return sentBackAsIs(card) ? SENT_BACK : null;
}

const SENT_BACK = 'the ~/.claude change was sent back and its files are the same. Change them, or send claudeChange with paths [] to withdraw it';
/** Whether the card's change for Lime was sent back since its done brought it. */
const sentBackAsIs = (card: HiveTask): boolean => limeChangeOpen(card) && card.claudeChange?.proposed !== sendBackMark(card);

/** The done loop's step for a done that carries claudeChange: 'pending' while git builds the commit the reviewer reads. */
export function claudeChangeStep(this: HiveManager, msg: HiveMessage, partial: Record<string, unknown>, writtenAtMs: number, full: string, archived: string): 'none' | 'pending' | 'refused' | 'ok' {
  const configDir = this.claudeConfigDir;
  if (msg.act !== 'done' || !configDir) return 'none';
  const brings = partial.claudeChange !== undefined;
  if (!brings && (msg.from === this.bossId() || partial.partial === true || partial.needsBossDecision)) return 'none';
  const tasks = this.reviewLedger();
  const card = resolveDoneCardCached(msg.from, msg, tasks, this.wakeCardsForDone(msg.from, msg, writtenAtMs)).card as unknown as HiveTask | undefined;
  if (card?.reviewOf || (!brings && (!card || card.status === 'done' || !limeChangeOpen(card)))) return 'none';
  const cardId = card?.id ?? msg.cardId ?? 'no card';
  const refuse = (reason: string, next = 'Fix it and send your done again.'): 'refused' => {
    this.appendLog({ kind: 'done-refused-claude-change', from: msg.from, id: cardId, reason });
    this.writeEditReceipt(msg.from, partial.receiptId, 'send', null, { ok: false, reason });
    this.send({ to: msg.from, act: 'inform', subject: `Done refused on ${cardId}: ~/.claude change`, body: `${reason}. ${next}` }, 'harness');
    this.store.rename(full, archived);
    return 'refused';
  };
  if (card && card.status !== 'done' && applyingAsk(card)) return refuse('Lime approved the ~/.claude change and it is being applied', 'Camp closes the card when it is live; send nothing more for it.');
  if (!brings) {
    const why = openChangeError(this, card as HiveTask, msg);
    return why ? refuse(why) : 'none';
  }
  const shape = claudeChangeShapeError(partial.claudeChange);
  const change = partial.claudeChange as ClaudeChangeArg;
  if (!card || card.status === 'done') {
    if (!shape && !change.paths.length) return 'none';
    const built = proposals.get(this)?.get(full);
    if (built && !built.settled) return 'pending';
    // The change was already on the card when it closed: the close landed it or mailed the Boss.
    if (built?.settled && 'change' in built.settled && card?.claudeChange?.head === built.settled.change.head) return 'none';
    // No open card, so no review can open: the worker cannot fix this by sending again, and the edit is only in its clone.
    const reason = card ? `${cardId} is already closed, so its ~/.claude change cannot be reviewed` : `the done resolves to no card of ${msg.from}, so its ~/.claude change cannot be reviewed`;
    const what = shape ?? `Files ${change.paths.join(', ')} in ${change.dir}, cloned at ${change.base}`;
    mailBoss(this, `${cardId}: ~/.claude change not proposed`, `${reason}. The live folder is unchanged and the done was refused. ${what}. To keep the change, reopen the card or give ${msg.from} a new one; the clone is in its scratch folder. The done read: ${msg.subject}`);
    return refuse(reason, 'Nothing was applied and the Boss has been told. Keep your clone; do not send the done again.');
  }
  if (shape) return refuse(shape);
  if (!change.paths.length) {
    if (card.claudeChange) this.patchTask(card.id, { claudeChange: undefined });
    return 'ok';
  }
  const mine = proposals.get(this) ?? new Map<string, Proposal>();
  proposals.set(this, mine);
  for (const file of mine.keys()) if (!this.store.exists(file)) mine.delete(file);
  const run = mine.get(full);
  if (!run) {
    const started: Proposal = { cardId: card.id };
    mine.set(full, started);
    const title = String(msg.subject ?? '').replace(`${card.id}: `, '').trim() || 'agent change';
    const dirs = openDirs(this, configDir);
    const { claudeChange: was } = card;
    const prior = was && !was.failed && !was.declined && !was.landed ? was : undefined;
    const check = (plan: ClaudePlan): void => {
      const why = planError(this, configDir, card.id, plan, change.byDefault === true, msg);
      if (why) throw new Error(why);
    };
    const scratch = join(this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot(), msg.from);
    queue = queue.then(async () => {
      try {
        started.settled = { change: await proposeClaudeChange({ configDir, dirs, scratch, change, cardId: card.id, title, prior, check }) };
      } catch (e) { started.settled = { error: e instanceof Error ? e.message : String(e) }; }
      this.routeOnce();
    }).catch((e) => { console.error('[claude-change] route after proposal:', e); });
    return 'pending';
  }
  if (!run.settled) return 'pending';
  if ('error' in run.settled) return refuse(run.settled.error);
  const next = run.settled.change;
  const mark = sendBackMark(card);
  // A different commit voids an accept of the one before it; a refused or declined change sent again starts over.
  const { claudeChange: had } = card;
  if (had && !had.failed && had.files === next.files && next.route === 'lime' && sentBackAsIs(card)) return refuse(SENT_BACK);
  if (had?.head !== next.head || had.failed || had.declined || had.landed) {
    this.patchTask(card.id, { claudeChange: { ...next, mark, proposed: mark }, reviewPassed: undefined });
    this.appendLog({ kind: 'claude-change-proposed', id: card.id, from: msg.from, head: next.head, paths: next.paths, route: next.route });
  } else if (had.mark !== mark) {
    this.patchTask(card.id, { claudeChange: { ...had, mark } });
  }
  return 'ok';
}

/** The stored patch's paths, unless the card was sent back since a done carried it. */
export function claudeCurrentPaths(card: HiveTask | undefined): string[] | undefined {
  return card?.claudeChange && card.claudeChange.mark === sendBackMark(card) ? card.claudeChange.paths : undefined;
}

/** The line that puts the exact commit in front of the reviewer. */
export function claudeReviewNote(card: HiveTask, configDir: string | null): string[] {
  const c = card.claudeChange;
  if (!c || !configDir || claudeHeadOf(card) !== c.head) return [];
  const then = c.route === 'lime' ? 'Your accept covers it: Camp then shows Lime exactly that commit and applies it only on Lime\'s yes.' : 'Your accept covers it: Camp then applies exactly that commit to the live folder.';
  return [`This card also changes ~/.claude: review commit ${c.head} (git -C ${configDir} show ${c.head}), files ${c.paths.join(', ')}. ${then}`];
}

/** The card fields an accept adds: null when the review read another ~/.claude commit than the card carries now. */
export function claudeAccept(card: HiveTask, reviewed: string | undefined): Partial<HiveTask> | null {
  const c = card.claudeChange;
  if (claudeHeadOf(card) !== reviewed) return null;
  // A change for Lime is accepted in the write that asks (askLime).
  return c && c.route !== 'lime' ? { claudeChange: { ...c, accepted: { mark: sendBackMark(card), ...(card.merge === false ? { noMerge: true as const } : {}) } } } : {};
}

const unsettled = (c: HiveTask | undefined): boolean => c?.status === 'done' && !!c.claudeChange && c.claudeChange.route !== 'lime' && !c.claudeChange.landed && !c.claudeChange.failed;

/** Every close goes through writeTasks: a card that turns done there has its ~/.claude change applied or dropped. A change
 *  for Lime is not landed by a close (claudeLedgerRules drops it); here only the refs of ended changes go. */
export function claudeOnClose(this: HiveManager, before: readonly HiveTask[], after: readonly HiveTask[]): void {
  const configDir = this.claudeConfigDir;
  if (!configDir) return;
  const ended = endedRefs(before, after);
  // After the write, and only what it left ended: a write that failed keeps its commits.
  if (ended.length) queueMicrotask(() => dropClaudeRefs(configDir, endedRefs(ended.map(({ id, head }) => before.find((b) => b?.id === id && b.claudeChange?.head === head) as HiveTask), (this.readLedger() ?? []) as HiveTask[])));
  for (const card of after) {
    if (unsettled(card) && before.find((b) => b?.id === card.id)?.status !== 'done') settle(this, card.id);
  }
}

/** Camp start: a card closed just before a restart still gets its landing. */
export function resumeClaudeChanges(this: HiveManager): void {
  if (!this.claudeConfigDir) return;
  openDirs(this, this.claudeConfigDir);
  for (const card of this.reviewLedger()) if (unsettled(card)) settle(this, card.id);
}

function settle(hive: HiveManager, cardId: string): void {
  queue = queue.then(async () => {
    const card = hive.cardRecord(cardId) as HiveTask | null;
    const configDir = hive.claudeConfigDir;
    if (!card || !configDir || !unsettled(card)) return;
    const change = card.claudeChange as ClaudeChange;
    const record = (outcome: Partial<ClaudeChange>): void => {
      hive.patchTask(cardId, { claudeChange: { ...change, ...outcome } });
      hive.appendLog({ kind: 'claude-change-settled', id: cardId, head: change.head, ...outcome });
    };
    if (card.merge === false && !change.accepted?.noMerge) {
      record({ failed: 'the card was dropped' });
      await dropClaudeRef(configDir, cardId);
      return;
    }
    const r = !claudeOpen(card) ? await landClaudeChange({ configDir, dirs: openDirs(hive, configDir), change }) : { why: 'the card closed with no accepted review of it' };
    if ('why' in r) {
      record({ failed: r.why });
      mailBoss(hive, `${cardId}: ~/.claude change not applied`, `${r.why}. The live folder is unchanged. The change is commit ${change.head} in ~/.claude (${change.paths.join(', ')}); a worker must redo it on a fresh clone.`);
      return;
    }
    record({ landed: r.sha });
    await dropClaudeRef(configDir, cardId);
    if (r.pushError) mailBoss(hive, `${cardId}: ~/.claude change applied but not pushed`, `Commit ${r.sha} is live in ~/.claude; the push failed: ${r.pushError}`);
  }).catch((e) => {
    console.error('[claude-change]', e);
    try { mailBoss(hive, `${cardId}: ~/.claude change failed`, String(e)); } catch { /* the error is in the console */ }
  });
}
