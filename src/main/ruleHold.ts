// Card 4946: a worker's done whose diff changes code a recorded rule names waits as a piece-held done (held-dones.json)
// until the assignee confirms the rules or commits an update. The judgment is ruleCheck.ts, run by the merge gate.
import { resolve } from 'node:path';
import type { CampSuiteEvidence } from './campMergeSuite';
import { handleHarnessFfMerge } from './harnessFfMerge';
import { mergeRoster } from './harnessFfMergeRepo';
import type { HiveManager } from './hive';
import { isBossMailTarget } from './bossMail';
import { type HiveMessage, type HiveTask, PIECE_HOLD_NOTE } from './hiveTypes';
import { ruleSkipsByRepo } from './projects';
import { campToolCall, campToolEngine } from '../shared/campToolCall';
import { ruleHoldAnswered, type CardRuleHold, type RuleSkipRow } from './ruleCheck';

const skipsLogged = new WeakMap<HiveManager, Set<string>>();
/** Logs a rule check that could not run. The done passes (a reminder never stops a merge), and one done is judged several times on
 *  its way to the merge, so each card, head and reason gets one row. */
export function logRuleSkip(hive: HiveManager, row: RuleSkipRow): void {
  const logged = skipsLogged.get(hive) ?? new Set<string>();
  skipsLogged.set(hive, logged);
  const key = JSON.stringify([row.id, row.head, row.reason]);
  if (logged.has(key)) return;
  logged.add(key);
  hive.appendLog({ ...row });
}

/** Stores the hold on the card, so a confirmation needs no git, and mails the worker the exact call. Never the Boss. `after`
 *  is left out when no done is held to replay (a Boss close, or a branch that moved during its review). */
export function tellRuleHold(hive: HiveManager, to: string, cardId: string, hold: CardRuleHold, reason: string, after?: string): void {
  const engine = campToolEngine(hive.registry().agents[to]?.provider);
  hive.patchTask(cardId, { ruleHold: hold } as Partial<Omit<HiveTask, 'id'>>);
  hive.appendLog({ kind: 'done-held-rules', id: cardId, from: to, branch: hold.branch, head: hold.head, rules: hold.entries.map((e) => e.path), ...(hold.wikilink ? { wikilink: true } : {}) });
  const confirm = hold.entries.length
    ? `\nRead each rule. For those still true: ${campToolCall('patch_my_card', engine)} ${JSON.stringify({ id: cardId, ruleCheck: hold.entries.map((e) => e.path), notesAppend: '<what you checked>' })}. For one your change made wrong: edit the rule file on ${hold.branch} and commit.`
    : '';
  const relink = hold.wikilink ? `\nFix the dead wikilinks on ${hold.branch} and commit.` : '';
  hive.send({ to, act: 'inform', subject: `Done held on ${cardId}: check the recorded rules`, body: `${reason}${confirm}${relink}\n${after ?? `No done is held for this: send ${campToolCall('finish_card', engine)} again once it is settled.`}` }, 'harness');
}

/** Holds a done the merge gate held on recorded rules, before the card is parked or reviewed. True when held. Takes the
 *  merge child's answer, or evaluates here (a fake git, or no child); autoFfMergeOnDone then reads the same answer. */
export function holdDoneOnRules(this: HiveManager, msg: HiveMessage, full: string, archived: string, evidence: CampSuiteEvidence | undefined, dryRun = !!this.mergeReviewer): boolean {
  const reg = this.registry();
  if (msg.act !== 'done' || msg.from === reg.godId || reg.agents[msg.from]?.isGod || !isBossMailTarget(msg.to, reg.godId ?? 'god')) return false;
  if (!this.presetFfResult) {
    this.openLedgerBatch();
    const roster = mergeRoster(reg.agents);
    this.presetFfResult = { result: handleHarnessFfMerge(msg.from, msg, this.ledgerBatch?.tasks ?? [], this.ffDeps(), roster, false, evidence, dryRun, undefined, this.wakeCardsForDone(msg.from, msg, this.writtenAtOf(msg))) };
  }
  const result = this.presetFfResult.result;
  if (!result || !('ruleHold' in result) || !result.ruleHold || !result.cardId) return false;
  this.presetFfResult = null;
  this.holdDoneForPiece(result.cardId, 'ruleCheck', { from: msg.from, full, archived });
  tellRuleHold(this, msg.from, result.cardId, result.ruleHold, result.reason, PIECE_HOLD_NOTE);
  if (evidence) this.settleSuiteLanding(full, 'declined');
  this.campSuiteOutbox.delete(full);
  this.campSuiteRetries.delete(full);
  this.clearVerifying(full);
  this.endGateHold(full, 'released');
  this.store.rename(full, archived);
  return true;
}

/** The hold for a done whose review card opens with no merge step first (approval gated, sent back, no reviewer). The
 *  evaluation is a dry run and its answer is dropped, so nothing merges here; a failed one is logged and goes on to the review. The
 *  message is marked, not copied: a copy loses its write time and wake cards. */
export function holdBeforeReview(this: HiveManager, msg: HiveMessage, full: string, archived: string, at: { id: string; head?: string }): 'pending' | 'held' | 'clear' {
  msg.beforeReview = true;
  try {
    if (this.ffMergeGate(full, msg, undefined, true) === 'pending') return 'pending';
    return holdDoneOnRules.call(this, msg, full, archived, undefined, true) ? 'held' : 'clear';
  } catch (e) {
    console.warn('[ruleCheck] before review', e);
    logRuleSkip(this, { kind: 'rule-check-skipped', id: at.id, head: at.head ?? '', reason: `rule check before review threw: ${e instanceof Error ? e.message : String(e)}` });
    return 'clear';
  } finally { this.presetFfResult = null; }
}

/** The held done may be judged again: every held rule is confirmed, or the branch has a new commit. A card with no hold
 *  on it changed hands, and its new worker sends its own done. */
export function rulePieceLanded(this: HiveManager, card: HiveTask): boolean {
  const hold = card.ruleHold;
  if (!hold) return false;
  if (ruleHoldAnswered(card)) return true;
  // The project now skips every name it was held on.
  const skip = ruleSkipsByRepo(this.root())[resolve(hold.repo)]?.names ?? [];
  if (!hold.wikilink && hold.entries.every((e) => e.idents.every((n) => skip.includes(n)))) return true;
  const tip = this.gitRead(hold.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${hold.branch}`]);
  return tip.status === 0 && tip.stdout.trim() !== hold.head;
}
