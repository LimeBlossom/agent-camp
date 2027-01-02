// Card 799: the harness closes (or tells the Boss) when a merged card's last owed review verdict lands, and
// refuses Pichu's close request for a card that still owes verdicts. Both read the one close gate, never a copy of it.
import { mergesOf, owedFindingsOf } from './reviewVerdicts';
import { reviewVerdictsCloseError } from './taskPatchGates';
import { unlandedAcceptLine } from './acceptLanded';
import { reviewerSeatIdsOf } from '../shared/reviewReport';
import { PICHU_ID } from '../shared/bossLane';
import type { HiveManager } from './hive';
import type { HiveMessage, HiveTask } from './hiveTypes';

type Raw = Record<string, unknown>;

/** The close gate's refusal while merge-review verdicts are owed, or undefined. */
function owedError(this: HiveManager, card: HiveTask): string | undefined {
  const cards = (this.tasks() as { tasks?: HiveTask[] }).tasks ?? [];
  return reviewVerdictsCloseError(card as unknown as Raw, {}, cards as unknown as Raw[], this.reviewFindingIdsOf(card), reviewerSeatIdsOf(this.registry().agents as never), (id) => !!this.archivedCard(id));
}

const mergedWithFindings = (card: HiveTask | null | undefined): card is HiveTask =>
  !!card && !['done', 'declined', 'failed'].includes(card.status as string) && mergesOf(card as unknown as Raw).length > 0 && owedFindingsOf(card).length > 0;

/** After a reviewVerdicts patch: when the card now owes none, close it in the harness, or mail the Boss once when the close is the Boss's call. */
export function verdictsLanded(this: HiveManager, id: string): void {
  const card = this.cardRecord(id) as HiveTask | null;
  if (!mergedWithFindings(card) || owedError.call(this, card)) return;
  const merges = mergesOf(card as unknown as Raw);
  const mark = `${owedFindingsOf(card).map((f) => f.id).join(',')}@${String((merges[merges.length - 1] as unknown as Raw).sha ?? '')}`;
  if ((card as unknown as Raw).verdictsReadyMark === mark) return;
  // A replayed accept whose close was refused only for these verdicts closes the way it was first tried, from that accept.
  const last = merges[merges.length - 1];
  const replayed = !!card.reviewPassed && card.replayedHead === card.reviewPassed.head;
  const verdict = replayed ? this.closeVerdictOf(card) : undefined;
  const waitsOnLime = verdict?.close === false && verdict.who === 'lime';
  const replayedOut = replayed && !waitsOnLime ? this.closeReplayedReviewDone(id, last.sha, last.target, true) : 'refused';
  const outcome = replayedOut !== 'refused' ? replayedOut : this.closeAfterMerge('harness', (this.cardRecord(id) as HiveTask | null) ?? card, true, false);
  this.appendLog({ kind: 'verdicts-complete', id, outcome });
  // 'worker': the worker's own paperwork closes it; 'lime': an approval is pending that the Boss cannot give.
  if (outcome !== 'boss') return;
  const n = owedFindingsOf(card).length;
  // No stored mark would remail the Boss on every later verdict patch: send only once the mark is stored.
  if (!this.patchTask(id, { verdictsReadyMark: mark } as Partial<Omit<HiveTask, 'id'>>)) {
    this.appendLog({ kind: 'verdicts-mark-refused', id });
    return;
  }
  const unlanded = unlandedAcceptLine.call(this, (this.cardRecord(id) as HiveTask | null) ?? card, String((last as unknown as Raw).sha ?? ''));
  this.send({
    to: this.registry().godId ?? 'god', act: 'inform', bossKind: 'verdicts-recorded',
    subject: `${id}: all ${n} verdicts recorded, ready to close`,
    body: `${id} is merged and every merge-review verdict is recorded (${n}). The harness could not close it itself; the close is yours.${unlanded ? ` ${unlanded}` : ''}`
  }, 'harness');
}

/** True when text names the card id as a whole token (task-1-1 does not match task-1-12). */
const namesCard = (text: string, id: string): boolean =>
  new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

/** Why Pichu's close request to the Boss is refused (a merged card in it still owes verdicts), or null. */
export function pichuCloseRefusal(this: HiveManager, msg: HiveMessage): string | null {
  if (msg.from !== PICHU_ID) return null;
  const text = `${msg.subject}\n${msg.body}`;
  if (!/\bclos(e|ing)\b/i.test(text)) return null;
  const cards = (this.tasks() as { tasks?: HiveTask[] }).tasks ?? [];
  const owing = cards.filter((c) => c?.id && namesCard(text, c.id) && mergedWithFindings(c) && owedError.call(this, c));
  if (!owing.length) return null;
  return `${owing.map((c) => c.id).join(', ')} still owes merge-review verdicts, so Pikachu cannot close it yet. Do not relay a close: the harness sends Pikachu the close once the last verdict is recorded.`;
}
