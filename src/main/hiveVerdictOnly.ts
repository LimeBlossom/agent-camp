// Card 435: a visual-judgment gate's done carries a verdict (the result), not a branch to merge. When its branch has no
// diff outside worker scratch files the done skips the Code Reviewer, so it is never sent back for branch content.

import { verdictOnlyDiff } from '../shared/verdictOnly';
import type { HiveMessage, HiveTask } from './hiveTypes';
import type { HiveManager } from './hive';

/** 'verdict-only': route the done with no review card; 'review': today's path; 'pending': a git read is in flight. */
export function verdictOnlyStep(this: HiveManager, card: HiveTask, msg: HiveMessage, writtenAtMs: number): 'verdict-only' | 'review' | 'pending' {
  if (card.kind !== 'visual-judgment') return 'review';
  let files: string[] | undefined;
  if (this.gitPends(writtenAtMs, () => {
    const info = this.reviewMergeInfo(card, msg);
    if (!info.repo || !info.branch || !info.head || !info.target) return; // unresolvable merge info fails closed to review
    const base = this.gitRead(info.repo, ['merge-base', info.target, info.head]);
    const b = base.status === 0 ? base.stdout.trim() : '';
    if (!b) return; // an uncertain read fails closed to review
    const diff = this.gitRead(info.repo, ['diff', '--name-only', '--no-renames', b, info.head]);
    if (diff.status === 0) files = diff.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  })) return 'pending';
  if (!files || !verdictOnlyDiff(card.kind, files)) return 'review';
  this.appendLog({ kind: 'review-skipped-verdict-only', id: card.id, files: files.length });
  return 'verdict-only';
}
