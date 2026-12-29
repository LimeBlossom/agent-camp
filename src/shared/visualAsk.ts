/** Whether an ask's text shows Lime a picture or video. Shared by the ask_lime gate, the ledger check and the verdict voiding, so they agree. */

import { classifyAskAnswer } from './askAnswerClass';

// A backticked absolute path may hold spaces: ask_lime embeds a video that way, under whatever the hive path is.
const VISUAL_ASK_MEDIA_RE = /!\[[^\]]*\]\([^)]+\)|`\/[^`\n]+\.(?:png|jpe?g|gif|webp|mp4|m4v|webm)`|(?:^|[\s`("'\[])\/[^\s`)"'\]<>]+\.(?:png|jpe?g|gif|webp|mp4|m4v|webm)(?=$|[\s`)"'\].,;:])/i;

export function isVisualAskText(q: unknown): boolean {
  return typeof q === 'string' && VISUAL_ASK_MEDIA_RE.test(q);
}

type Entry = Record<string, unknown>;

/** The latest answered ask that showed a picture or a video: an older one never speaks over it. */
export function latestVisualAnswer(card: Entry): Entry | undefined {
  if (!Array.isArray(card.humanQA)) return undefined;
  return card.humanQA.filter((q): q is Entry => !!q && typeof q === 'object' && isVisualAskText((q as Entry).q)
    && typeof (q as Entry).a === 'string' && !!((q as Entry).a as string).trim() && !(q as Entry).dismissedAt).pop();
}

/** True when an answered ask approves: by its answer, or, on an ask that names its approving options, by the approval the
 *  Boss recorded against it afterwards (answer_ask recorded:true). */
export function visualAnswerApproves(entry: Entry): boolean {
  if (classifyAskAnswer(entry, entry.a as string) === 'approve') return true;
  return Array.isArray(entry.approves) && Array.isArray(entry.recordedApprovals) && entry.recordedApprovals.length > 0;
}

/** The latest visual ask that names its approving options and still has no approval: where the Boss's recorded one belongs. */
export function heldVisualAnswer(card: Entry): Entry | undefined {
  const last = latestVisualAnswer(card);
  return last && Array.isArray(last.approves) && !visualAnswerApproves(last) ? last : undefined;
}
