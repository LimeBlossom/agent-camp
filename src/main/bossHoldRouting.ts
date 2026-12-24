// Pure: what a routed Boss hold writes. No disk, git or processes.
import * as path from 'node:path';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { imageLinks } from './screenshotSwap';
import { costLine, costMarker } from './askCost';
import { isArtCard } from '../shared/workKind';
import { workedByLine } from '../shared/cardModels';
import type { HiveTask } from './hiveTypes';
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

/** Card 467: a card with no merge to approve (a review-only gate: no branch, testsReady or approveAction) never gets a merge-approval ask,
 *  unless Lime's gate is explicit (approvalRequired or an open ask): that hold stays even with nothing to merge. */
export function mergeAskOwed(card: Raw, hint: Raw = {}): boolean {
  return approvalSourceOf(card, hint) !== undefined || card.approvalRequired === true || hasOpenHumanQA(card);
}

/** Workers may write the link from the repo side (hive/research/...); the root is already the hive dir. */
const HIVE_PREFIX = /^\.?\/?hive\//;

const MEDIA_PATH = /(?:^|[\s`("'\[])(\/[^\s`)"'\]<>]+\.(?:png|jpe?g|mp4|webm))(?=$|[\s`)"'\].,;:])/gi;
const VIDEO_EXT = /\.(?:mp4|webm)$/i;

/** The media a merge ask embeds: every markdown image and every absolute .png/.jpg/.mp4/.webm path in the card's brief or result
 *  (the latest done writes both) that exists. Relative links resolve from the hive root. Order kept, duplicates dropped. */
export function approvalReviewMedia(card: Raw & { id: string }, hiveRoot: string, exists: (p: string) => boolean): { images: string[]; videos: string[] } {
  const text = [card.brief, card.result].map((v) => (typeof v === 'string' ? v : '')).join('\n');
  const found: string[] = [];
  const add = (p: string): void => { if (exists(p) && !found.includes(p)) found.push(p); };
  for (const link of imageLinks(text)) add(link.startsWith('/') ? path.normalize(link) : path.resolve(hiveRoot, link.replace(HIVE_PREFIX, '')));
  for (const m of text.matchAll(MEDIA_PATH)) add(path.normalize(m[1]));
  return { images: found.filter((p) => !VIDEO_EXT.test(p)), videos: found.filter((p) => VIDEO_EXT.test(p)) };
}

/** A card whose merge ask must show something: art kinds, or a bug fix. */
export function askNeedsMedia(card: Raw): boolean {
  return isArtCard(card) || card.bugFix === true;
}

/** What a visual or bug-fix card's worker is told when its merge ask would carry no image. */
export function noReviewImageInstruction(cardId: string): string {
  return `${cardId}: the harness cannot ask Lime to approve the merge because the card shows no review image: its brief and result hold no image or video file that exists. Save one under hive/research/${cardId}/, embed it in your brief or result as ![review](hive/research/${cardId}/<file>.png) (or name its absolute path), then send your done again.`;
}

/** The task-patch body that opens a Lime approval ask on the card, the same shape ask_lime on_approve writes. */
export function approvalAskBody(card: { id: string; title?: unknown; tokens?: unknown }, o: { reason: string; netHigher: boolean; action?: ApproveAction; images?: string[]; videos?: string[]; worker?: string }): Raw {
  const title = str(card.title) ?? card.id;
  const reply = o.action ? approveReplyLine(o.action) : 'Answer yes to approve.';
  const cost = costLine(card.tokens as never);
  const q = `**${title}: approve the merge?**\n\nThe harness held it: ${o.reason}.${o.worker ? `\n\n${o.worker}` : ''}${cost ? `\n\n${cost}` : ''}\n\n${reply}${o.images?.length ? `\n\n${o.images.map((p) => `![review](${p})`).join('\n')}` : ''}${o.videos?.length ? `\n\n${o.videos.map((p) => `\`${p}\``).join('\n')}` : ''}\n\n${costMarker(card.tokens as never)}`;
  return {
    id: card.id,
    humanQAAppend: { q, ...(o.action ? {} : { answers: 'yes_no' }), ...(o.netHigher ? { tokensAsk: true } : {}) },
    ...(o.action ? { approveAction: o.action } : {})
  };
}

/** Who did the work and on which model(s), for the merge ask (ask_lime adds the same model line). */
export function approvalWorkerLine(card: { models?: HiveTask['models'] }, owner: string, nameOf: (id: string) => string): string {
  const agents = [...new Set((card.models ?? []).map((r) => r.agent).filter(Boolean))];
  const names = (agents.length ? agents : owner ? [owner] : []).map(nameOf).join(', ');
  return `${names ? `Worker: ${names}. ` : ''}${workedByLine(card.models) || 'Model(s) that did this work: not recorded'}`;
}

/** The note a stale-branch card goes back with. */
export function rebaseInstruction(cardId: string, reason: string, branch?: string): string {
  return `${cardId}: held as stale (${reason}). Rebase ${branch ? `\`${branch}\`` : 'your branch'} onto the current target, rerun the scoped checks, then send a new done naming the full SHA of the rebased tip.`;
}
