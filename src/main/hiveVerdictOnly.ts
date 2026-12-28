// Card 435: a visual-judgment gate's done carries a verdict (the result), not a branch to merge. When its branch has no
// diff outside worker scratch files, no Code Reviewer is asked: the harness closes it if a PASS of the checker's is still
// live and no FAIL of theirs is kept, else holds it for the Boss. A real diff or a failed git read goes to review.

import { existsSync } from 'node:fs';
import { currentStep, onLastStep, type StepsCard } from '../shared/cardSteps';
import { reviewerSeatIdsOf } from '../shared/reviewReport';
import { isPictureCheck, verdictOnlyDiff } from '../shared/verdictOnly';
import { branchChangedFiles } from './approvedMerge';
import { doneBranchClaims, senderWorkerName } from './doneCard';
import { resolveRepoKind, targetBranch } from './harnessFfMerge';
import { newestPerPicture, visualVerdictOf, visualVerdictsOf, type VisualVerdict } from './visualVerdict';
import { autoCloseVerdict, derivedCoverage, planTaskMessage } from './taskPatch';
import type { HiveMessage, HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

/** The checker's own branches and their tips. A check commits nothing, so reviewMergeInfo picks no branch for one.
 *  Undefined (so the done goes to review) when the card types a branch, the checker's `<name>/<card>` branch is not
 *  there, or git cannot resolve a branch the done names as the checker's own. */
function checkerHeads(this: HiveManager, card: HiveTask, msg: HiveMessage): { repo: string; target: string; heads: string[] } | undefined {
  const deps = this.ffRepoDeps();
  const kind = resolveRepoKind(card as unknown as Record<string, unknown>, '', null, deps?.repos);
  const repo = kind ? deps?.repos?.[kind] : undefined;
  const typed = card.branch || (card.testsReady as { branch?: unknown } | undefined)?.branch;
  if (!kind || !repo || !msg.from || typed) return undefined;
  const prefix = `${senderWorkerName(msg.from)}/`;
  const claimed = doneBranchClaims(msg).filter((b) => b.toLowerCase().startsWith(prefix));
  const heads: string[] = [];
  for (const branch of new Set([`${prefix}${card.id}`, ...claimed])) {
    const head = this.resolveBranchHead(repo, branch);
    if (!head) return undefined;
    heads.push(head);
  }
  return { repo, target: targetBranch(kind, deps?.bases), heads };
}

/** Every file the check's branches change since they left the target; undefined when anything cannot be read. */
function checkFiles(this: HiveManager, card: HiveTask, msg: HiveMessage): string[] | undefined {
  const info = this.reviewMergeInfo(card, msg);
  const at = !info.branch ? checkerHeads.call(this, card, msg)
    : info.repo && info.head && info.target ? { repo: info.repo, target: info.target, heads: [info.head] } : undefined;
  if (!at) return undefined;
  const files: string[] = [];
  for (const head of at.heads) {
    const base = this.gitRead(at.repo, ['merge-base', at.target, head]);
    const from = base.status === 0 ? base.stdout.trim() : '';
    if (!from) return undefined;
    const diff = this.gitRead(at.repo, ['diff', '--name-only', '--no-renames', from, head]);
    if (diff.status !== 0) return undefined;
    files.push(...diff.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
  }
  return files;
}

/** This checker's verdicts since the check card opened, on the check or a card it judges. Only these typed records
 *  decide; the done's prose does not. `kept` is the newest per picture and survives a void; `livePass` is a PASS still
 *  in a card's visualVerdict, which every void clears. */
function checkVerdicts(card: HiveTask, msg: HiveMessage, ledger: HiveTask[]): { kept: VisualVerdict[]; livePass: boolean } {
  const since = Date.parse(card.createdAt);
  const judged = ledger.filter((t) => t.id === card.id || card.related?.includes(t.id) || t.dependsOn?.includes(card.id));
  const counts = (v: VisualVerdict) => v.by === msg.from && Date.parse(v.at) >= since;
  return {
    kept: newestPerPicture(judged.flatMap(visualVerdictsOf).filter(counts)),
    livePass: judged.map(visualVerdictOf).some((v) => !!v && v.verdict === 'PASS' && counts(v))
  };
}

/** 'verdict-only': route the done with no review card; 'hold': no live PASS or a kept FAIL, the Boss decides (a code
 *  reviewer cannot judge a picture); 'review': today's path; 'pending': a git read is in flight. */
export function verdictOnlyStep(this: HiveManager, card: HiveTask, msg: HiveMessage, writtenAtMs: number): 'verdict-only' | 'hold' | 'review' | 'pending' {
  const gate = card as unknown as StepsCard;
  if (!isPictureCheck(gate)) return 'review';
  let files: string[] | undefined;
  if (this.gitPends(writtenAtMs, () => { files = checkFiles.call(this, card, msg); })) return 'pending';
  if (!files || !verdictOnlyDiff(gate, files)) return 'review';
  const { kept, livePass } = checkVerdicts(card, msg, (this.readLedger() ?? []) as HiveTask[]);
  if (!livePass || kept.some((v) => v.verdict === 'FAIL')) return 'hold';
  this.appendLog({ kind: 'review-skipped-verdict-only', id: card.id, files: files.length });
  return 'verdict-only';
}

/** Holds a check with no passing record on the Boss, who is mailed its result; the cards that depend on it stay blocked. */
export function holdCheck(this: HiveManager, card: HiveTask, msg: HiveMessage): void {
  const { kept } = checkVerdicts(card, msg, (this.readLedger() ?? []) as HiveTask[]);
  const fails = kept.filter((v) => v.verdict === 'FAIL');
  // A kept record with no FAIL among them is a PASS that is no longer live.
  const why = fails.length ? `recorded FAIL on ${fails.map((v) => v.imagePath).join(', ')}`
    : kept.length ? 'no live PASS (its PASS was cancelled)' : 'no visual_verdict record for it';
  // Keeping the done hands the card off (doneAwaitsBoss), so the checker is free while the Boss decides.
  this.patchTask(card.id, { bossTriage: { at: new Date().toISOString(), reason: `picture check not passed: ${why}`, waitingOn: 'boss', done: this.storedDone(msg) } });
  this.appendLog({ kind: 'verdict-only-check-held', id: card.id, fails: fails.length });
  this.bossException(card.id, 'check-held', `check-held:${msg.id}`, `${card.id}: picture check held, decide what happens`, [
    `${card.id} (${card.title}) finished with ${why}, so Camp neither closed it nor opened a code review. Cards that depend on it stay blocked.`,
    'Close it if the result is acceptable, or send the card at fault back.',
    ...(fails.length ? ['A recorded FAIL keeps counting on this check until the same picture gets a PASS: after a fix pictured anew, close it by hand.'] : []),
    `Result from ${msg.from}:`,
    String((card as { result?: unknown }).result ?? ''),
    String(msg.subject ?? ''),
    String(msg.body ?? '').slice(0, 6000)
  ].filter(Boolean).join('\n'));
}

/** Closes a verdict-only check through the harness's own close gates, so the cards that depend on it start now. Only
 *  the "a visual card is Lime's to close" gate is waived, as nothing merges. False leaves the card to the usual park. */
export function closeOnVerdict(this: HiveManager, cardId: string, msg: HiveMessage): boolean {
  const ledger = (this.readLedger() ?? []) as Record<string, unknown>[];
  const card = ledger.find((t) => t?.id === cardId) as HiveTask | undefined;
  if (!card || card.status === 'done' || !onLastStep(card as unknown as StepsCard)) return false;
  const verdict = String((card as { result?: unknown }).result || msg.body || msg.subject || '').trim();
  const step = currentStep(card as unknown as StepsCard).number;
  const derived = (derivedCoverage(card as unknown as Record<string, unknown>) ?? []) as { step: number }[];
  const coverage = derived.some((c) => c.step === step) || !verdict ? derived : [...derived, { step, evidence: verdict.split('\n')[0] }];
  const findingIds = this.reviewFindingIdsOf(card);
  const gates = autoCloseVerdict({ ...card, coverage } as unknown as Record<string, unknown>, ledger, {
    verdictOnly: true, archived: (id) => !!this.archivedCard(id), findingIds, reviewerId: reviewerSeatIdsOf(this.registry().agents as never),
    exists: (p) => existsSync(p), branchFiles: (w, b, h, m) => branchChangedFiles(w, b, h, m)
  });
  const p = gates.close ? planTaskMessage({
    act: 'task-patch', sender: 'harness', isBoss: true, tasks: ledger, now: new Date().toISOString(), reviewFindingIds: () => findingIds,
    body: { id: cardId, status: 'done', result: verdict, coverage, notesAppend: 'closed by the harness on the check\'s verdict: nothing to merge' }
  }) : undefined;
  if (p?.ok && p.kind === 'patch') this.patchTask(cardId, p.patch as Partial<Omit<HiveTask, 'id'>>);
  // Read back: the patch path keeps a card that owes Lime a question open.
  if ((this.readLedger() as HiveTask[] | null)?.find((t) => t?.id === cardId)?.status !== 'done') {
    this.appendLog({ kind: 'verdict-only-close-held', id: cardId, reason: !gates.close ? gates.reason : p && !p.ok ? p.reason : 'the card stayed open' });
    return false;
  }
  this.appendLog({ kind: 'verdict-only-closed', id: cardId });
  return true;
}
