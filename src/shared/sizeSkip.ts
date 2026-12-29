import { cardOwner } from './settleHandoff';
import { ROUTE_PENDING } from './reviewWait';
// Card 1485: a done whose change is small merges with no Code Reviewer card. The size is measured at done time from
// `git diff --numstat --summary --no-renames <merge-base> <head>`, never taken from the lane chosen at creation.

/** At most this many changed lines (added plus deleted) skip the review card. Lime may adjust. */
export const SIZE_SKIP_MAX_LINES = 30;
/** At most this many changed files skip the review card. Lime may adjust. */
export const SIZE_SKIP_MAX_FILES = 2;

export interface SizeDiff {
  lines: number;
  files: number;
  /** A numstat row of "-\t-" (a binary file): its lines are unknown. */
  binary: boolean;
  /** Every --summary line except "delete mode": a create, rename, copy or mode change. */
  summary: string[];
}

export function parseNumstat(text: string): SizeDiff {
  const out: SizeDiff = { lines: 0, files: 0, binary: false, summary: [] };
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    const row = /^(\d+|-)\t(\d+|-)\t/.exec(raw);
    if (row) {
      out.files++;
      if (row[1] === '-' || row[2] === '-') out.binary = true;
      else out.lines += Number(row[1]) + Number(row[2]);
      continue;
    }
    if (/^\s*delete mode /.test(raw)) continue;
    out.summary.push(raw.trim());
  }
  return out;
}

export interface SizeSkipCard {
  status?: unknown;
  assignee?: unknown;
  handedOff?: unknown;
  escalation?: unknown;
  escalationHistory?: unknown;
  sentBackHead?: unknown;
  review?: { by?: unknown } | null;
  netHigherHeld?: unknown;
}
/** reviewWaitValid (a ROUTE_PENDING mark is the done in flight, not a reviewer): the card's review wait holds (HiveManager.validReviewWait, card 858); a stale by does not count. */
export interface SizeSkipCtx { sender: string; limeApproval: boolean; owed: number; reviewWaitValid?: boolean }
export type SizeSkipVerdict = { skip: true; lines: number; files: number } | { skip: false; reason: string };

/** Why the card itself must be reviewed whatever its diff size, or undefined. Escalation and open findings win. */
export function sizeSkipCardRefusal(card: SizeSkipCard, ctx: SizeSkipCtx): string | undefined {
  if (card.status === 'done') return 'the card is closed';
  // Card 3523: the done hands the card off, which releases its assignee; its author (handedOff.by) is still the sender.
  if (cardOwner(card) !== ctx.sender) return 'the card is assigned to someone else';
  if (card.escalation) return 'the card is escalated';
  if (Array.isArray(card.escalationHistory) && card.escalationHistory.length > 0) return 'the card was escalated before';
  if (typeof card.sentBackHead === 'string' && card.sentBackHead) return 'the card was sent back';
  if ((card.sentBackHead as { noCodeChange?: unknown } | undefined)?.noCodeChange === true) return 'the card was sent back with no code change, so its done needs a review';
  if (ctx.owed > 0) return 'the card owes merge review findings';
  if (card.review && card.review.by && card.review.by !== ROUTE_PENDING && ctx.reviewWaitValid !== false) return 'the card is already with the reviewer';
  if (ctx.limeApproval) return 'the card needs Lime\'s approval';
  if (card.netHigherHeld === true) return 'the card is held for a net-higher token approval';
  return undefined;
}

export function sizeSkipVerdict(card: SizeSkipCard, diff: SizeDiff, ctx: SizeSkipCtx): SizeSkipVerdict {
  const refused = sizeSkipCardRefusal(card, ctx);
  if (refused) return { skip: false, reason: refused };
  if (diff.binary) return { skip: false, reason: 'the diff has a binary file' };
  if (diff.summary.length) return { skip: false, reason: `the diff creates, renames, copies or re-modes a file (${diff.summary[0]})` };
  if (diff.lines <= 0 || diff.files <= 0) return { skip: false, reason: 'the diff is empty' };
  if (diff.lines > SIZE_SKIP_MAX_LINES) return { skip: false, reason: `${diff.lines} changed lines is over ${SIZE_SKIP_MAX_LINES} lines` };
  if (diff.files > SIZE_SKIP_MAX_FILES) return { skip: false, reason: `${diff.files} changed files is over ${SIZE_SKIP_MAX_FILES} files` };
  return { skip: true, lines: diff.lines, files: diff.files };
}
