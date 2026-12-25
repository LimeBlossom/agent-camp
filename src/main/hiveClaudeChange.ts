// A card's proposed ~/.claude change through the done, the review and the close (claudeProposal.ts does the git).
import { join } from 'node:path';
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask } from './hiveTypes';
import { claudeChangeShapeError, claudeWritable, dropClaudeRef, landClaudeChange, proposeClaudeChange, type ClaudeChange, type ClaudeChangeArg, type ClaudeWritable } from './claudeProposal';
import { resolveDoneCardCached } from './doneCard';
import { sendBackMark } from './sentBackWork';
import { hiveScratchRoot } from './workspacePaths';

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

/** The done loop's step for a done that carries claudeChange: 'pending' while git builds the commit the reviewer reads. */
export function claudeChangeStep(this: HiveManager, msg: HiveMessage, partial: Record<string, unknown>, writtenAtMs: number, full: string, archived: string): 'none' | 'pending' | 'refused' | 'ok' {
  const configDir = this.claudeConfigDir;
  if (msg.act !== 'done' || partial.claudeChange === undefined || !configDir) return 'none';
  const tasks = this.reviewLedger();
  const card = resolveDoneCardCached(msg.from, msg, tasks, this.wakeCardsForDone(msg.from, msg, writtenAtMs)).card as unknown as HiveTask | undefined;
  if (card?.reviewOf) return 'none';
  const cardId = card?.id ?? msg.cardId ?? 'no card';
  const refuse = (reason: string, next = 'Fix it and send your done again.'): 'refused' => {
    this.appendLog({ kind: 'done-refused-claude-change', from: msg.from, id: cardId, reason });
    this.writeEditReceipt(msg.from, partial.receiptId, 'send', null, { ok: false, reason });
    this.send({ to: msg.from, act: 'inform', subject: `Done refused on ${cardId}: ~/.claude change`, body: `${reason}. ${next}` }, 'harness');
    this.store.rename(full, archived);
    return 'refused';
  };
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
    const scratch = join(this.approvedMergeDeps.scratchRoot ?? hiveScratchRoot(), msg.from);
    queue = queue.then(async () => {
      try {
        started.settled = { change: await proposeClaudeChange({ configDir, dirs, scratch, change, cardId: card.id, title, prior: card.claudeChange }) };
      } catch (e) { started.settled = { error: e instanceof Error ? e.message : String(e) }; }
      this.routeOnce();
    }).catch((e) => { console.error('[claude-change] route after proposal:', e); });
    return 'pending';
  }
  if (!run.settled) return 'pending';
  if ('error' in run.settled) return refuse(run.settled.error);
  const next = run.settled.change;
  // A different commit voids an accept of the one before it.
  if (card.claudeChange?.head !== next.head) {
    this.patchTask(card.id, { claudeChange: next, reviewPassed: undefined });
    this.appendLog({ kind: 'claude-change-proposed', id: card.id, from: msg.from, head: next.head, paths: next.paths });
  }
  return 'ok';
}

/** True while the card carries a ~/.claude change with no accept since its last send-back: its done always gets a review card. */
export function claudeUnreviewed(card: HiveTask | undefined): boolean {
  return !!card?.claudeChange && card.claudeChange.accepted?.mark !== sendBackMark(card);
}

/** The line that puts the exact commit in front of the reviewer. */
export function claudeReviewNote(card: HiveTask, configDir: string | null): string[] {
  const c = card.claudeChange;
  if (!c || !configDir) return [];
  return [`This card also changes ~/.claude: review commit ${c.head} (git -C ${configDir} show ${c.head}), files ${c.paths.join(', ')}. Your accept covers it: Camp then applies exactly that commit to the live folder.`];
}

/** The card fields an accept adds: null when the review read another ~/.claude commit than the card carries now. */
export function claudeAccept(card: HiveTask, reviewed: string | undefined): Partial<HiveTask> | null {
  const c = card.claudeChange;
  if (c?.head !== reviewed) return null;
  return c ? { claudeChange: { ...c, accepted: { mark: sendBackMark(card), ...(card.merge === false ? { noMerge: true as const } : {}) } } } : {};
}

const unsettled = (c: HiveTask | undefined): boolean => c?.status === 'done' && !!c.claudeChange && !c.claudeChange.landed && !c.claudeChange.failed;

/** Every close goes through writeTasks: a card that turns done there has its ~/.claude change applied or dropped. */
export function claudeOnClose(this: HiveManager, before: readonly HiveTask[], after: readonly HiveTask[]): void {
  if (!this.claudeConfigDir) return;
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
    const r = !claudeUnreviewed(card) ? await landClaudeChange({ configDir, dirs: openDirs(hive, configDir), change }) : { why: 'the card closed with no accepted review of it' };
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
