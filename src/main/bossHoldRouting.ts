// Pure: what a routed Boss hold writes. No disk, git or processes.
import { type ApproveAction, approveReplyLine, validateApproveAction } from './approvedMerge';

type Raw = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** The merge action Lime's Approve answer runs, from the first source that names each field: the hint (the reviewer's
 *  review.of), the card's reviewPassed, then its testsReady / old approveAction. Undefined when no usable merge is named. */
export function approvalSourceOf(card: Raw, hint: Raw = {}): ApproveAction | undefined {
  const passed = (card.reviewPassed ?? {}) as Raw;
  const ready = (card.testsReady ?? {}) as Raw;
  const old = (card.approveAction ?? {}) as Raw;
  const pick = (k: string): string | undefined => str(hint[k]) ?? str(passed[k]) ?? str(old[k]) ?? (k === 'worktree' ? str(ready.worktree) : undefined);
  const candidate = { type: 'merge', repo: pick('repo') ?? pick('worktree'), worktree: pick('worktree'), branch: pick('branch'), target: pick('target'), head: pick('head') };
  return validateApproveAction(candidate, 'patch') === null ? (candidate as unknown as ApproveAction) : undefined;
}

/** The task-patch body that opens a Lime approval ask on the card, the same shape ask_lime on_approve writes. */
export function approvalAskBody(card: { id: string; title?: unknown }, o: { reason: string; netHigher: boolean; action?: ApproveAction }): Raw {
  const title = str(card.title) ?? card.id;
  const reply = o.action ? approveReplyLine(o.action) : 'Answer yes to approve.';
  const q = `**${title}: approve the merge?**\n\nThe harness held it: ${o.reason}.\n\n${reply}`;
  return {
    id: card.id,
    humanQAAppend: { q, ...(o.action ? {} : { answers: 'yes_no' }), ...(o.netHigher ? { tokensAsk: true } : {}) },
    ...(o.action ? { approveAction: o.action } : {})
  };
}

/** The note a stale-branch card goes back with. */
export function rebaseInstruction(cardId: string, reason: string, branch?: string): string {
  return `${cardId}: held as stale (${reason}). Rebase ${branch ? `\`${branch}\`` : 'your branch'} onto the current target, rerun the scoped checks, then send a new done naming the full SHA of the rebased tip.`;
}
