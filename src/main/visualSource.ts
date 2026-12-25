// Which branch a card's visual verdict is judged against (card 627). Moved out of hiveTaskMessages.ts for the line ceiling.
import { existsSync } from 'node:fs';
import { replayAuthor } from '../shared/settleHandoff';
import { approvalSourceOf } from './bossHoldRouting';
import { cardMergeBranch } from './harnessFfMergeRepo';
import { projectEntry } from './projects';
import type { VisualMergeSource } from './visualVerdict';
import type { HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

/** The branch the card's open review is reviewing, from its review card: the card itself may name none by then. */
function reviewedBranch(mgr: HiveManager, card: HiveTask): string | undefined {
  const id = card.review?.reviewCard;
  const reviewOf = id ? (mgr.readLedger() as HiveTask[] | null)?.find((t) => t?.id === id)?.reviewOf : undefined;
  return reviewOf?.card === card.id ? reviewOf.branch : undefined;
}

/** A card's merge source: the branch `hint` or its open review names, else the merge path's pick for its worker. */
export function visualSourceForCard(mgr: HiveManager, card: HiveTask, hint?: VisualMergeSource): VisualMergeSource | undefined {
  const raw = card as unknown as Record<string, unknown>;
  const recorded = approvalSourceOf(raw, (hint ?? {}) as Record<string, unknown>);
  if (recorded && hint?.branch) return recorded;
  const hiveRoot = mgr.root();
  const project = typeof card.project === 'string' && card.project.trim() ? card.project.trim() : undefined;
  const proj = hiveRoot && project ? projectEntry(hiveRoot, project) : undefined;
  const repo = hint?.repo ?? hint?.worktree ?? (proj?.ok ? proj.entry.repo ?? undefined : undefined) ?? recorded?.repo;
  const target = hint?.target ?? (proj?.ok ? proj.entry.base ?? undefined : undefined) ?? recorded?.target;
  let branch = hint?.branch ?? reviewedBranch(mgr, card);
  if (!branch && repo && existsSync(repo)) {
    const roster = Object.entries(mgr.registry().agents ?? {}).map(([id, a]) => ({ id, name: a.name }));
    branch = cardMergeBranch(repo, card, card.review?.done, replayAuthor(card), roster, target ?? '') ?? undefined;
  }
  if (recorded && (!branch || branch === recorded.branch)) return recorded;
  branch = branch ?? [card.branch, raw.resolvedBranch].find((b): b is string => typeof b === 'string' && !!b.trim())?.trim(); // a missing branch is still named in the refusal
  if (!repo && !branch) return undefined;
  return { repo, worktree: repo, branch: branch ?? '', target, head: hint?.head };
}
