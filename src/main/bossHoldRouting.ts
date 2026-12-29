// Pure: what a routed Boss hold writes. No disk, git or processes.
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { declaresNetHigher } from './harnessFfMerge';
import { hasOpenHumanQA } from './autoUnblockDependents';
import { imageLinks } from './screenshotSwap';
import { costKey, costLine } from './askCost';
import { workedByLine } from '../shared/cardModels';
import type { HiveTask } from './hiveTypes';
import { isArtCard } from '../shared/workKind';
import { type ApproveAction, validateApproveAction } from './approvedMerge';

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

const ASKED_CHARS = 500;
const MAX_QUESTIONS = 10;

/** Workers may write the link from the repo side (hive/research/...); the root is already the hive dir. */
const HIVE_PREFIX = /^\.?\/?hive\//;

/** Any path with a directory, absolute or relative. A relative one counts only when it exists under the hive root, so a repo file does not. */
const MEDIA_PATH = /(?:^|[\s`("'\[])([^\s`()"'\[\]<>]*\/[^\s`)"'\]<>]+\.(?:png|jpe?g|gif|webp|mp4|m4v|mov|webm))(?=$|[\s`)"'\].,;:])/gi;
export const VIDEO_EXT = /\.(?:mp4|m4v|mov|webm)$/i;

/** The media a merge ask embeds: every markdown image and every image or video path, absolute or from the hive root, in the
 *  card's brief or result (the latest done writes both) that exists. A relative path must stay inside the hive. Order kept, duplicates dropped. */
export function approvalReviewMedia(card: Raw & { id: string }, hiveRoot: string, exists: (p: string) => boolean): { images: string[]; videos: string[] } {
  const text = [card.brief, card.result].map((v) => (typeof v === 'string' ? v : '')).join('\n');
  const found: string[] = [];
  const add = (p: string): void => { if (exists(p) && !found.includes(p)) found.push(p); };
  const root = path.resolve(hiveRoot);
  const addNamed = (p: string): void => {
    if (p.startsWith('/')) return add(path.normalize(p));
    const full = path.resolve(root, p.replace(HIVE_PREFIX, ''));
    if (full.startsWith(root + path.sep)) add(full);
  };
  for (const link of imageLinks(text)) addNamed(link);
  for (const m of text.matchAll(MEDIA_PATH)) addNamed(m[1]);
  return { images: found.filter((p) => !VIDEO_EXT.test(p)), videos: found.filter((p) => VIDEO_EXT.test(p)) };
}

/** An art card or a bug fix. Tells a review-only art gate from a merge; what a merge ask to Lime must show is mergeAskLook (visualVerdict.ts). */
export function askNeedsMedia(card: Raw): boolean {
  return isArtCard(card) || card.bugFix === true;
}

/** What a visual or bug-fix card's worker is told when its merge ask would carry no image. */
export function noReviewImageInstruction(cardId: string): string {
  return `${cardId}: the harness cannot ask Lime to approve the merge because the card shows no review image: its brief and result hold no image or video file that exists. Save one under hive/research/${cardId}/, embed it in your brief or result as ![review](hive/research/${cardId}/<file>.png) (or name its absolute path), then send your done again.`;
}

/** What the worker is told when the card names a video Lime's phone cannot play. */
export function unplayableMediaInstruction(cardId: string, files: string[]): string {
  return `${cardId}: the harness cannot ask Lime to approve the merge because the phone view cannot play ${files.join(', ')}. Convert it to .mp4, name the .mp4 instead in your brief and result, then send your done again.`;
}

/** Who did the work, for the Boss's ask: the Camp names of the card's agents (else its owner) and their models. */
export function heldWorkerLine(card: { models?: HiveTask['models'] }, owner: string, nameOf: (id: string) => string): string {
  const agents = [...new Set((card.models ?? []).map((r) => r.agent).filter(Boolean))];
  const names = (agents.length ? agents : owner ? [owner] : []).map(nameOf).join(', ');
  return `${names ? `Worker: ${names}. ` : ''}${workedByLine(card.models) || 'Model(s) that did this work: not recorded'}`;
}

/** The Boss's line for a merge Lime already approved that is now held: it asks for no new yes. */
export const approvedHeldLine = (branch: string, why: string): string => `Lime approved ${branch}, but the merge is held: ${why}. The merge retries by itself once you answer.`;

/** Lines of the mail that hands an approval hold to the Boss. The harness writes Lime no ask: the Boss checks the work and asks. */
export function approvalHoldMail(card: Raw & { id: string }, o: { reason: string; action?: Omit<ApproveAction, 'worktree'> & { worktree?: string }; document?: { paths: string[]; questions: string[] }; images?: string[]; videos?: string[]; leftOut?: string[]; measured?: number; worker?: string; done?: { from: string; subject: string; body: string }; openAsks?: { q: string; head?: string }[] }): { subject: string; body: string } {
  const title = str(card.title) ?? card.id;
  const description = str(card.description);
  const cost = declaresNetHigher(card) ? costLine(card.tokens as never) : '';
  const media = [...(o.images ?? []), ...(o.videos ?? [])];
  const lines = [
    `Card ${card.id}: ${title}`,
    o.worker ?? '',
    description ? `Asked to do: ${description.replace(/\s+/g, ' ').slice(0, ASKED_CHARS)}` : '',
    // A document hold's reason may speak of a merge the card does not have.
    o.action ? `Held: ${o.reason}.` : `Held: the card waits for Lime's look at a document; there is no branch.`,
    o.action ? [`Branch: ${o.action.branch}`, o.action.worktree ? `Worktree: ${o.action.worktree}` : '', `Head: ${o.action.head}`, `Target: ${o.action.target}`].filter(Boolean).join('\n') : '',
    o.document ? (o.document.paths.length ? `Document:\n${o.document.paths.map((p) => `- ${p}`).join('\n')}` : 'Document: no file was named.') : '',
    o.document?.questions.length ? `Open questions:\n${o.document.questions.map((q) => `- ${q}`).join('\n')}` : '',
    media.length ? `Media:\n${media.map((p) => `- ${p}`).join('\n')}` : '',
    o.leftOut?.length ? `Left out of the media, images the card names: ${o.leftOut.join(' ')}` : '',
    o.done ? `Done from ${o.done.from}: ${o.done.subject}\n${o.done.body}` : '',
    cost,
    o.measured ? `Measured against the merge base: +${o.measured} characters of prompt or tool-description text on every turn that carries it.` : '',
    ...(o.openAsks ?? []).map((a) => `An ask is already open on the card: "${a.q.split('\n', 1)[0]}"${a.head ? ` (written for head ${a.head})` : ''}. It was written for something else; check whether it still stands.`),
    o.action ? 'Check the work, then ask Lime with ask_lime and an on_approve merge action, or send the card back.' : 'Read the document, then ask Lime what needs his answer with ask_lime, or send the card back.'
  ];
  return { subject: `${card.id}: approval held, check the work before you ask Lime`, body: lines.filter(Boolean).join('\n\n') };
}

const DOC_PATH = /(?:^|[\s`("'\[])([^\s`()"'\[\]<>]+\.(?:md|html|pdf|txt))(?=$|[\s`)"'\].,;:])/gi;
/** An agent's and the Boss's running notes: named in a brief in passing, and edited all day. */
const NOTES_FILE = /^(?:memory|memory-archive|my-tasks|start-packet|board)\.md$/i;

/** The documents a card with no branch hands over: the files its brief and result name that exist, their open questions, and the text the hand-off key is taken from. */
export function approvalDocument(card: Raw, hiveRoot: string, authorDir: string | undefined, exists: (p: string) => boolean, read: (p: string) => string): { paths: string[]; questions: string[]; content: string } {
  const text = [card.brief, card.result].map((v) => (typeof v === 'string' ? v : '')).join('\n');
  const paths: string[] = [];
  for (const m of text.matchAll(DOC_PATH)) {
    const named = m[1];
    if (NOTES_FILE.test(path.basename(named))) continue;
    const found = named.startsWith('/') ? [path.normalize(named)] : [path.resolve(hiveRoot, named.replace(HIVE_PREFIX, '')), ...(authorDir ? [path.resolve(authorDir, named)] : [])];
    const p = found.find(exists);
    if (p && !paths.includes(p)) paths.push(p);
  }
  const contents = paths.map((p) => read(p));
  const questions: string[] = [];
  for (const body of [...contents, text]) {
    // The heading level of the open questions section being read, 0 outside one: its subheadings stay inside it.
    let level = 0;
    for (const line of body.split('\n')) {
      const heading = /^(#+)\s+(?:\d+(?:\.\d+)*[.)]?\s+)?(open questions)?/i.exec(line);
      if (heading) { if (heading[2]) level = heading[1].length; else if (heading[1].length <= level) level = 0; continue; }
      const q = line.replace(/^\s*(?:[-*]|\d+\.)\s*/, '').trim();
      if (q && (level || q.endsWith('?')) && !questions.includes(q)) questions.push(q);
    }
  }
  return { paths, questions: questions.slice(0, MAX_QUESTIONS), content: paths.length ? contents.join('\0') : String(card.result ?? '') };
}

/** What one hand-off is about: a changed head, target, document or cost makes it a new one. `failed` names an approved merge that did not land. */
export function approvalKey(action: ApproveAction | undefined, content: string, tokens: unknown, failed = ''): string {
  const about = action ? [action.head, action.branch, action.target] : [createHash('sha1').update(content).digest('hex')];
  return [...about, costKey(tokens as never), failed].join('|');
}

/** The note a stale-branch card goes back with. */
export function rebaseInstruction(cardId: string, reason: string, branch?: string): string {
  return `${cardId}: held as stale (${reason}). Rebase ${branch ? `\`${branch}\`` : 'your branch'} onto the current target, rerun the scoped checks, then send a new done naming the full SHA of the rebased tip.`;
}
