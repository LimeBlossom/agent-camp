// The rules a card's ~/.claude change follows, read from the card alone (hiveClaudeChange.ts and claudeConfigApply.ts act on them).
// A change is on one of two routes: 'review' lands on the reviewer's accept, 'lime' asks Lime after it (claudeConfigApply.ts).
import type { ClaudeChange, ClaudeFile } from './claudeProposal';
import type { ConfigChange, HiveTask } from './hiveTypes';
import { isSmallCard } from '../shared/smallLane';
import { isCardBlocked } from '../shared/waitingOn';

/** Which send-back was the card's latest when a piece of work was queued. */
export function sendBackMark(card: HiveTask): string {
  return `${card.sendBacks ?? 0}:${card.sentBackHead?.at ?? ''}`;
}

/** Whether a review accepted `head` and no send-back or ~/.claude change has reopened it since: no new review opens on it. */
export function acceptStandsAt(card: HiveTask, head: string): boolean {
  const history = Array.isArray(card.reviewHistory) ? card.reviewHistory : [];
  const accepted = [...history].reverse().find((h) => h.verdict === 'accept' && h.head === head);
  if (!accepted || claudeOpen(card)) return false;
  if (card.sentBackHead && card.sentBackHead.at >= accepted.at) return false;
  return !history.some((h) => h.verdict === 'send_back' && h.at > accepted.at);
}

/** The card was closed before its change landed: the change is over, and a reopened card starts without it. */
export const DROPPED = 'dropped';

type Entry = NonNullable<HiveTask['humanQA']>[number];
type BoundEntry = Entry & { configChange: ConfigChange & { head: string } };

/** An ask the harness made for the card's own change. The Boss's ask_lime claude-config asks carry no head. */
export const isBoundAsk = (e: Entry | null | undefined): e is BoundEntry => !!e?.configChange?.head;

/** A change for Lime that has not ended: waiting for its review or answer, or refused and owed new files. */
export const limeChangeOpen = (card: HiveTask | undefined): boolean => {
  const c = card?.claudeChange;
  return c?.route === 'lime' && !c.landed && !c.declined && c.failed !== DROPPED;
};

/** True while the card's ~/.claude change still needs a review: its done always gets a review card, and it is not finished work. */
export function claudeOpen(card: HiveTask | undefined): boolean {
  const c = card?.claudeChange;
  if (!card || !c) return false;
  return c.route === 'lime' ? limeChangeOpen(card) : c.accepted?.mark !== sendBackMark(card);
}

/** A small card's done gets no review, unless its ~/.claude change needs one or it was sent back:
 *  nothing merges at a sent-back head without a new accept, so any sent-back small card needs the review too. */
export function smallCardSkipsReview(card: HiveTask): boolean {
  return isSmallCard(card as { lane?: unknown }) && !claudeOpen(card) && !card.sentBackHead;
}

/** The commit a review of the card reads now: none once Lime's no, a refusal or the landing ended it. */
export function claudeHeadOf(card: HiveTask): string | undefined {
  const c = card.claudeChange;
  return c && (c.route !== 'lime' || (limeChangeOpen(card) && !c.failed)) ? c.head : undefined;
}

/** The change a new done or a new copy builds on; a declined, dropped or landed one is not carried on. */
export const carriedChange = (card: HiveTask): ClaudeChange | undefined =>
  (card.claudeChange && !card.claudeChange.landed && !card.claudeChange.declined && card.claudeChange.failed !== DROPPED ? card.claudeChange : undefined);

export const applyingAsk = (card: HiveTask | undefined): boolean => (card?.humanQA ?? []).some((e) => isBoundAsk(e) && e.configChange.state === 'applying');

/** Lime's yes covers only the accepted commit the card carries now. */
export function askStands(card: HiveTask, change: ConfigChange): boolean {
  const c = card.claudeChange;
  return card.status !== 'done' && !!c && c.head === change.head && !c.failed && !c.declined && !c.landed && c.accepted?.mark === sendBackMark(card);
}

/** How Lime ended an ask, as told to a worker. */
export const answerLine = (e: { a?: string }): string => (e.a?.trim() ? `Lime answered: ${e.a.trim()}` : 'Lime dismissed the question without an answer');

/** Each file a config diff writes, as "mode sha" ('' when it deletes the file). */
function filesOfDiff(diff: string): ClaudeFile[] {
  return diff.split(/^diff --git /m).slice(1).flatMap((part) => {
    const names = part.slice(0, part.indexOf('\n'));
    const path = names.slice(2, (names.length - 1) / 2);
    const [, sha, mode] = /^index [0-9a-f]+\.\.([0-9a-f]+)(?: (\d+))?$/m.exec(part) ?? [];
    if (/^deleted file mode /m.test(part)) return [{ path, to: '' }];
    const now = /^new (?:file )?mode (\d+)$/m.exec(part)?.[1] ?? mode;
    return sha && now ? [{ path, to: `${now} ${sha}` }] : [];
  });
}

/** Every change of the card Lime said no to, with its files. */
export function declinedChanges(card: HiveTask): Array<{ line: string; files: ClaudeFile[]; head?: string }> {
  return (card.humanQA ?? []).flatMap((e) => (e?.configChange?.state === 'declined' ? [{ line: answerLine(e), files: filesOfDiff(e.configChange.diff), head: e.configChange.head }] : []));
}

/** Why these files are Lime's declined ones sent again, or null. A file named by hand next to new ones may be asked again. */
export function declineRefusal(card: HiveTask, files: ClaudeFile[], byDefault: boolean): string | null {
  for (const no of declinedChanges(card)) {
    const again = files.filter((f) => no.files.some((d) => d.path === f.path && d.to === f.to)).map((f) => f.path);
    if (again.length && again.length === files.length && again.length === no.files.length) return `${again.join(', ')}: this is the change Lime was already asked about. ${no.line}. Send other files, or claudeChange with paths [] to withdraw it`;
    if (byDefault && again.length) return `the change still holds ${again.join(', ')} as already declined. ${no.line}. Undo it in your copy, or name in paths every file to send`;
  }
  return null;
}

/** Whether the ref that keeps the change's commit is still needed: a review, an ask or the next copy may read it. */
const keepsRef = (card: HiveTask | undefined): boolean => !!card && card.status !== 'done' && !!card.claudeChange && !card.claudeChange.landed && card.claudeChange.failed !== DROPPED;

/** The changes a write ended, whose refs can go. A 'review' change is settled after its card closes (hiveClaudeChange.ts settle). */
export function endedRefs(before: readonly HiveTask[], after: readonly HiveTask[]): Array<{ id: string; head: string }> {
  const now = new Map(after.map((c) => [c?.id, c]));
  return before.flatMap((was) => {
    const head = was?.claudeChange?.head;
    if (!head || !keepsRef(was)) return [];
    const is = now.get(was.id);
    return keepsRef(is) || (is?.claudeChange && is.claudeChange.route !== 'lime') ? [] : [{ id: was.id, head }];
  });
}

/** Every ledger write passes here (writeTasks): a change whose card closed is dropped, and an ask about a commit the card no
 *  longer stands behind is closed, in the write that made it so. `onMain` tells an apply that already moved main, which goes on. */
export function claudeLedgerRules(cards: HiveTask[], now: string, onMain: (commit: string) => boolean): HiveTask[] {
  return cards.map((card) => {
    if (!card || (card.claudeChange?.route !== 'lime' && !card.humanQA?.some(isBoundAsk))) return card;
    let out = card;
    if (card.status === 'done' && limeChangeOpen(card)) {
      if (card.humanQA?.some((e) => isBoundAsk(e) && e.configChange.state === 'applying' && !!e.configChange.commit && onMain(e.configChange.commit))) return card;
      const { accepted: _accepted, ...change } = card.claudeChange as ClaudeChange;
      out = { ...card, claudeChange: { ...change, failed: DROPPED } };
    }
    let dismissed = false;
    const spent: Partial<ConfigChange> = { state: 'refused', reason: 'the card was closed', told: true };
    const humanQA = out.humanQA?.map((e) => {
      if (!isBoundAsk(e) || e.dismissedAt || askStands(out, e.configChange)) return e;
      const { state } = e.configChange;
      // An approval still on its way to the apply is refused there, with its reason; only a close ends it here.
      if (state === 'applying' || (e.a && !state)) return out.status === 'done' && !out.claudeChange?.landed ? { ...e, configChange: { ...e.configChange, ...spent } } : e;
      if (e.a || state) return e;
      dismissed = true;
      return { ...e, dismissedAt: now, supersededBy: now };
    });
    if (humanQA?.some((e, i) => e !== out.humanQA?.[i])) out = { ...out, humanQA };
    return dismissed && out.status === 'blocked' && !isCardBlocked(out, cards) ? { ...out, status: 'todo' } : out;
  });
}
