/**
 * Harness-owned visual verdict record (card 650): ties Snivy's PASS/FAIL to the exact
 * branch head commit and judged image SHA-256, voids it on Lime non-approval, rework, or
 * head movement, and gates merge asks and done-with-merge on visual cards.
 * Runs under plain node: no electron.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isArtCard } from '../shared/workKind';
import { approveAsked } from '../shared/approveAsked';
import { isVisualAskText } from '../shared/visualAsk';
import { approvalSourceOf } from './bossHoldRouting';
import { GENERATED_PATHSPEC, git as approvedGit } from './approvedMerge';
import { compareRebase } from './cleanRebase';

export const VISUAL_VERDICT_ACT = 'visual-verdict';

export interface VisualVerdict {
  verdict: 'PASS' | 'FAIL';
  by: string;
  head: string;
  imagePath: string;
  imageSha256: string;
  at: string;
  question: string;
  /** The thing the art depicts ("crowbar|pry bar": accepted names), or "none: <what it shows>" for effects and layout. */
  depicts?: string;
  /** What looks right or wrong, compared with the reference. */
  comparison?: string;
  reference?: VisualImage;
  blind?: VisualBlindNaming;
  /** Other `depicts` this card's blind answers were asked under, so a rename cannot pass unseen. */
  earlierDepicts?: string[];
}

export interface VisualImage { imagePath: string; imageSha256: string }

/** What fresh sessions, shown only the player-size image, said it was (card 582). The harness runs them (visualBlind.ts). */
export interface VisualBlindNaming extends VisualImage { answers: string[]; need: number; head: string; at: string; model: string }

/** The answers kept on the card under the image's hash (`blindHeard`): an image is asked once, so no resend rolls again.
 *  It outlives a voided verdict. */
export interface VisualBlindHeard extends VisualImage { answers: string[]; need: number; at: string; model: string; depicts: string[] }

/** One answer is luck: on the rejected crowbar icon 1 fresh session in 9 said "A rusty crowbar." */
export const BLIND_VOTES = { count: 3, need: 2 };

export function blindVotes(cfg?: { count?: number; need?: number }): { count: number; need: number } {
  const { count, need } = { ...BLIND_VOTES, ...cfg };
  return Number.isInteger(count) && Number.isInteger(need) && need >= 1 && need <= count ? { count, need } : BLIND_VOTES;
}

export function blindHeardOf(card: unknown): VisualBlindHeard[] {
  return isRaw(card) && Array.isArray(card.blindHeard) ? (card.blindHeard as VisualBlindHeard[]) : [];
}

const NO_OBJECT_RE = /^none\b/i;
const PIXEL_MEASUREMENT_RE = /\d\s*-?\s*(?:px|pixels?)\b/i;

/** True when `depicts` names a recognizable thing, so a PASS needs a blind naming and a reference. */
export function depictsObject(depicts: string): boolean {
  return !NO_OBJECT_RE.test(depicts);
}

const words = (s: string): string => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** Any of these in the first line of a blind answer means it is not a naming: "A crowbar, not a cane." names two things. */
const NEGATION_RE = / (?:not|no|never|none|nothing|nor|neither|without|unlike|cannot) /;

/** True when the first line of a blind answer names one of the things in `depicts` as whole words (plural allowed).
 *  The line is refused outright when it holds any negation word or a question mark, so the rule never has to work out
 *  which mention is the negated one: "Not a crowbar.", "A crowbar? No, a cane." and "A crowbar, not a cane." name nothing. */
export function blindNamingMatches(depicts: string, answer: string): boolean {
  const line = answer.trim().split('\n')[0];
  if (line.includes('?')) return false;
  const said = words(line.replace(/n['’]t\b/gi, ' not'));
  if (NEGATION_RE.test(said)) return false;
  return depicts.split(/[|,]/).map(words).filter((n) => n.trim()).some((n) =>
    [n, `${n.trimEnd()}s `, `${n.trimEnd()}es `].some((form) => said.includes(form)));
}

export function blindAnswersPass(depicts: string, answers: string[], need: number): boolean {
  return need >= 1 && answers.filter((a) => blindNamingMatches(depicts, a)).length >= need;
}

export const quotedAnswers = (answers: string[]): string => answers.map((a) => `"${a}"`).join(', ');

export type VisualVerdictVoidCause = 'lime-non-approval' | 'reviewer-send-back' | 'boss-rework' | 'head-moved';

export interface VisualMergeSource {
  repo?: string;
  worktree?: string;
  branch?: string;
  target?: string;
  head?: string;
}

type Raw = Record<string, unknown>;
type GitLikeResult = { ok: boolean; out?: string } | { status: number | null; stdout: string; stderr?: string };
export type VisualGitRunner = (cwd: string, args: string[]) => GitLikeResult;

const VISUAL_REVIEWER_ROLE_RE = /\b(?:visual\s+(?:taste|critic|reviewer)|image\s+verification)\b/i;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** Player-visible asset paths whose diff makes a code card require a visual verdict (coordinating with card 644). */
export const PLAYER_VISIBLE_ASSET_RE = /(?:^|\/)(?:Assets\/.*\.(?:png|jpe?g|psd|mat|prefab|unity|shader|shadergraph|vfx|anim|controller|fbx|glb|gltf)|StreamingAssets\/.*\.(?:png|jpe?g|webp|mp4|webm))$/i;

const NAMED_FILES_MAX = 3;

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

function runGit(cwd: string, args: string[], gitCmd?: VisualGitRunner): { ok: boolean; out: string } {
  if (gitCmd) {
    const r = gitCmd(cwd, args);
    if ('ok' in r) return { ok: !!r.ok, out: String(r.out ?? '').trim() };
    return { ok: r.status === 0, out: String(r.stdout ?? '').trim() };
  }
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trim() };
}

/** True when an agent's registry role is a visual reviewer / image verification role (e.g. Snivy). */
export function isVisualReviewerRole(role: unknown): boolean {
  return typeof role === 'string' && VISUAL_REVIEWER_ROLE_RE.test(role);
}

/** Validate a visual-verdict request payload from the visual_verdict tool or outbox act. */
export type VisualVerdictRequest = {
  id: string; verdict: 'PASS' | 'FAIL'; head: string; imagePath: string; question: string;
  depicts: string; blindImagePath: string; referenceImagePath: string; comparison: string;
};

export function visualVerdictRequest(body: unknown):
  | ({ ok: true } & VisualVerdictRequest)
  | { ok: false; error: string } {
  if (!isRaw(body)) return { ok: false, error: 'visual-verdict body must be an object' };
  const id = str(body.id);
  const verdict = str(body.verdict);
  const head = str(body.head).toLowerCase();
  const imagePath = str(body.imagePath);
  const question = str(body.question);
  if (!id) return { ok: false, error: 'visual-verdict requires card id' };
  if (verdict !== 'PASS' && verdict !== 'FAIL') return { ok: false, error: 'visual-verdict verdict must be PASS or FAIL' };
  if (!HEX_SHA_RE.test(head)) return { ok: false, error: 'visual-verdict requires a git commit sha for head' };
  if (!imagePath) return { ok: false, error: 'visual-verdict requires imagePath' };
  if (!question) return { ok: false, error: 'visual-verdict requires question' };
  const depicts = str(body.depicts);
  const blindImagePath = str(body.blindImagePath);
  const referenceImagePath = str(body.referenceImagePath);
  const comparison = str(body.comparison);
  if (!depicts) return { ok: false, error: 'visual-verdict requires depicts: the name(s) of the thing the art shows ("crowbar|pry bar"), or "none: <what it shows>" for effects and layout' };
  if (!depictsObject(depicts)) {
    if (!/^none\s*:\s*\S/i.test(depicts)) return { ok: false, error: 'visual-verdict depicts "none" must say what the image shows: "none: <what it shows>"' };
  } else {
    const missing = [
      ...(verdict === 'PASS' && !blindImagePath ? ['blindImagePath (the object alone at the size the player sees, with no title or labels)'] : []),
      ...(!referenceImagePath ? ['referenceImagePath (a photo of the real thing, or the approved concept)'] : []),
      ...(!comparison ? ['comparison (shape and construction as a whole, against the reference)'] : [])
    ];
    if (missing.length) return { ok: false, error: `visual-verdict ${verdict} on ${depicts} requires ${missing.join(', ')}` };
  }
  if (verdict === 'FAIL' && PIXEL_MEASUREMENT_RE.test(comparison)) {
    return { ok: false, error: 'visual-verdict FAIL comparison must say what looks wrong and compared with what; leave each pixel measurement to the artist' };
  }
  return { ok: true, id, verdict, head, imagePath, question, depicts, blindImagePath, referenceImagePath, comparison };
}

/** Extract a well-formed VisualVerdict from a card, or undefined. */
export function visualVerdictOf(card: unknown): VisualVerdict | undefined {
  if (!isRaw(card) || !isRaw(card.visualVerdict)) return undefined;
  const v = card.visualVerdict;
  const verdict = v.verdict === 'PASS' || v.verdict === 'FAIL' ? v.verdict : undefined;
  const by = str(v.by);
  const head = str(v.head).toLowerCase();
  const imagePath = str(v.imagePath);
  const imageSha256 = str(v.imageSha256).toLowerCase();
  const at = str(v.at);
  const question = str(v.question);
  if (!verdict || !by || !head || !imagePath || !imageSha256 || !at || !question) return undefined;
  const depicts = str(v.depicts);
  const comparison = str(v.comparison);
  const image = (x: unknown): x is Raw => isRaw(x) && !!str(x.imagePath) && !!str(x.imageSha256);
  return {
    verdict, by, head, imagePath, imageSha256, at, question,
    ...(depicts ? { depicts } : {}),
    ...(comparison ? { comparison } : {}),
    ...(image(v.reference) ? { reference: v.reference as unknown as VisualImage } : {}),
    ...(image(v.blind) && Array.isArray(v.blind.answers) ? { blind: v.blind as unknown as VisualBlindNaming } : {}),
    ...(Array.isArray(v.earlierDepicts) ? { earlierDepicts: v.earlierDepicts.map(str) } : {})
  };
}

/** One verdict per recorder and picture, the newest; on equal stamps the later entry. */
export function newestPerPicture(verdicts: readonly VisualVerdict[]): VisualVerdict[] {
  const by = new Map<string, VisualVerdict>();
  for (const v of verdicts) {
    const key = `${v.by} ${v.imageSha256}`;
    const kept = by.get(key);
    if (!kept || Date.parse(v.at) >= Date.parse(kept.at)) by.set(key, v);
  }
  return [...by.values()];
}

/** Every verdict recorded on the card: card.visualVerdict is only the last call and voids clear it, so card.visualVerdicts
 *  keeps them all. */
export function visualVerdictsOf(card: unknown): VisualVerdict[] {
  if (!isRaw(card)) return [];
  const kept = Array.isArray(card.visualVerdicts) ? card.visualVerdicts : [];
  return [...kept.map((visualVerdict) => visualVerdictOf({ visualVerdict })), visualVerdictOf(card)]
    .filter((v): v is VisualVerdict => v !== undefined);
}

/** The card fields a new verdict writes. The ledger is the one read now: the blind naming settles later, and another
 *  picture's verdict may have landed since the request. */
export function verdictPatch(ledger: unknown[], cardId: string, v: VisualVerdict): { visualVerdict: VisualVerdict; visualVerdicts: VisualVerdict[]; gateLookOwed: undefined } {
  const card = ledger.find((c) => isRaw(c) && c.id === cardId);
  return { visualVerdict: v, visualVerdicts: newestPerPicture([...visualVerdictsOf(card), v]), gateLookOwed: undefined };
}

/** Resolve the full 40-char commit SHA of `branch` in `repo`, or null on any git error. */
export function resolveBranchTipSha(repo: string, branch: string, gitCmd?: VisualGitRunner): string | null {
  if (!repo || !branch) return null;
  const res = runGit(repo, ['rev-parse', '--verify', `refs/heads/${branch}`], gitCmd);
  if (res.ok && FULL_SHA_RE.test(res.out)) return res.out.toLowerCase();
  const fallback = runGit(repo, ['rev-parse', '--verify', branch], gitCmd);
  if (fallback.ok && FULL_SHA_RE.test(fallback.out)) return fallback.out.toLowerCase();
  return null;
}

/** Commit timestamp in epoch ms for `sha` in `repo`, or null on any git/parse error (never 0). */
export function commitTimestampMs(repo: string, sha: string, gitCmd?: VisualGitRunner): number | null {
  if (!repo || !sha) return null;
  const res = runGit(repo, ['log', '-1', '--format=%cI', sha], gitCmd);
  if (!res.ok || !res.out) return null;
  const ms = Date.parse(res.out.split('\n')[0].trim());
  return Number.isFinite(ms) ? ms : null;
}

/** SHA-256 hex digest of a file on disk, or null when unreadable. */
export function sha256File(filePath: string, readFile: (p: string) => Buffer = (p) => fs.readFileSync(p)): string | null {
  try {
    return crypto.createHash('sha256').update(readFile(filePath)).digest('hex');
  } catch {
    return null;
  }
}

/** An ask's embedded media: `![alt](path)` or a backticked path. */
export const MEDIA_REFS = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)|`([^`\s]+)`/g;
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;

/** True when ask `q` shows the image `verdict` judged. An ask embeds a copy, so the bytes decide; the path decides only
 *  when the shown file cannot be read (a readable file at the judged path may hold a newer image). */
export function askShowsJudgedImage(q: string, verdict: VisualVerdict, hiveRoot = ''): boolean {
  return [...q.matchAll(MEDIA_REFS)].map((m) => m[1] ?? m[2] ?? m[3]).filter((p) => IMAGE_FILE.test(p)).some((p) => {
    const file = path.resolve(hiveRoot, p);
    const digest = sha256File(file);
    return digest ? digest === verdict.imageSha256 : file === path.resolve(hiveRoot, verdict.imagePath);
  });
}

/** True when any humanQA entry on the card embedded an image or video ask. */
export function cardHasPriorImageAsk(card: Raw): boolean {
  if (!Array.isArray(card.humanQA)) return false;
  return card.humanQA.some((e) => isRaw(e) && isVisualAskText(e.q));
}

/** True when a Lime ask `q` on `task` is a visual ask or merge-approval ask (so a non-approval answer voids visualVerdict).
 *  Unrelated non-visual questions return false and preserve visualVerdict. */
export function isVisualOrMergeAsk(task: Raw, q: string): boolean {
  if (approveAsked(task, q)) return true;
  if (isRaw(task.approveAction) && task.approveAction.q === q) return true;
  if (isRaw(task.spentApproveAction) && task.spentApproveAction.q === q) return true;
  return isVisualAskText(q);
}

/** True when `card` itself records a merge an answer can hold: a merge source or branch, or a head Snivy judged. A worker's branch
 *  that no field names is not seen here; campTools cardHasMerge looks for it in the repo. */
export function cardHasMergeSource(card: Raw): boolean {
  if (card.merge === false) return false;
  const source = approvalSourceOf(card);
  return !!(source?.branch || source?.head || str(card.branch)) || !!visualVerdictOf(card) || !!str(card.resolvedBranch)
    || (isRaw(card.testsReady) && !!str(card.testsReady.branch));
}

/** True when `card` needs a valid Snivy visual PASS at its current head before a merge ask or done-with-merge.
 *  Fails closed (returns true) if git diff errors on a merge source. */
export function cardNeedsVisualVerdict(card: Raw, source?: VisualMergeSource, gitCmd?: VisualGitRunner): boolean {
  if (card.merge === false) return false;
  const effSource = source ?? approvalSourceOf(card);
  const hasMergeSource = !!(effSource?.branch || effSource?.head || str(card.branch));
  if (isArtCard(card)) {
    // Review-only art card with no merge source goes to the Boss on close, not through the merge visual gate.
    return hasMergeSource;
  }
  if (!hasMergeSource) return false;
  if (cardHasPriorImageAsk(card)) return true;
  const repo = str(effSource?.repo) || str(effSource?.worktree);
  const target = str(effSource?.target);
  const ref = str(effSource?.head) || str(effSource?.branch);
  // A missing repo lands no merge: the merge path reports that failure itself (to the Boss), so the diff rule does not apply.
  if (repo && !fs.existsSync(repo)) return false;
  if (repo && target && ref) {
    const diff = runGit(repo, ['diff', '--name-only', `${target}...${ref}`], gitCmd);
    // Infra-unknown: fail closed so an asset-touching code card cannot bypass the visual gate on git error.
    if (!diff.ok) return true;
    return diff.out.split('\n').some((line) => PLAYER_VISIBLE_ASSET_RE.test(line.trim()));
  }
  return false;
}

/** A PASS judged at `from` that counts at `to`, a rebase of it. */
export interface VisualCarry { from: string; to: string }
export type VisualPass = { ok: true; verdict: VisualVerdict; carried?: VisualCarry } | ({ ok: false } & VisualRefusal);
/** `sharedBase`: the branch's own drawn files are as judged, and only what the new base changed in them voids the PASS. */
export interface VisualRefusal { reason: string; sharedBase?: true }

/** Files the game never draws (docs, agent rules, tests) and built outputs: a change to them alone leaves the picture as judged. */
const UNDRAWN_PATHSPEC = [
  ...GENERATED_PATHSPEC,
  ':(exclude,glob)*.md', ':(exclude,glob)docs/**/*.md', ':(exclude,glob)**/.claude/**',
  ':(exclude,glob)**/test/**', ':(exclude,glob)**/tests/**', ':(exclude,glob)**/Tests/**'
];

/** The card note for a carried PASS. */
export function carriedPassNote(carry: VisualCarry): string {
  return `Snivy's visual PASS was carried from ${carry.from.slice(0, 7)} to ${carry.to.slice(0, 7)}: the drawn files are the ones judged, and the new base changed none of them.`;
}

const namedFiles = (files: readonly string[]): string =>
  `${files.slice(0, NAMED_FILES_MAX).join(', ')}${files.length > NAMED_FILES_MAX ? ` and ${files.length - NAMED_FILES_MAX} more` : ''}`;

/** Null when a PASS judged at `judged` still holds at `tip`, else why not: over the drawn files the tip is git's replay of the
 *  judged head (or has the same ordered patches), and no asset the branch changes (its .meta counted with it) was also changed
 *  by a new base. */
function carryRefusal(judged: string, tip: string, source: VisualMergeSource | undefined): VisualRefusal | null {
  const repo = str(source?.repo) || str(source?.worktree);
  const target = str(source?.target);
  if (!repo || !target) return { reason: 'no repo and target are known to compare the patches in' };
  const match = compareRebase(repo, judged, tip, target, approvedGit, { pathspec: UNDRAWN_PATHSPEC, emptyIsReadable: true });
  if (match.kind === 'unreadable') return { reason: match.reason };
  if (match.kind === 'different') {
    return { reason: `the patches past ${target} are not the ones Snivy judged${match.files ? `: ${namedFiles(match.files)}` : ''}` };
  }
  const read = (args: string[]): string | null => {
    const r = approvedGit(repo, args);
    return r.status === 0 ? r.stdout : null;
  };
  const oldBase = read(['merge-base', target, judged])?.trim();
  const newBase = read(['merge-base', target, tip])?.trim();
  if (!oldBase || !newBase) return { reason: `the base of the branch on ${target} cannot be read` };
  const changed = (from: string, to: string): string[] | null =>
    read(['diff', '--name-only', '-z', '--no-renames', from, to, ...UNDRAWN_PATHSPEC])?.split('\0').filter(Boolean) ?? null;
  const baseFiles = changed(oldBase, newBase);
  // The judged head's files too: a judged commit the target took before the rebase is no longer in newBase..tip.
  const judgedFiles = changed(oldBase, judged);
  const tipFiles = changed(newBase, tip);
  if (!baseFiles || !judgedFiles || !tipFiles) return { reason: 'the files the new base changed cannot be read' };
  // Unity keeps an asset's import settings in its .meta: a change to either one changes what that asset draws.
  const asset = (f: string): string => f.replace(/\.meta$/, '');
  const own = new Set([...judgedFiles, ...tipFiles].map(asset));
  const shared = [...new Set(baseFiles.map(asset))].filter((f) => own.has(f));
  if (!shared.length) return null;
  return { reason: `the patches match, but the new base changed files this branch changes: ${namedFiles(shared)}`, sharedBase: true };
}

/** Check whether `card` holds a valid Snivy PASS for `resolvedHead` whose judged image still matches its recorded SHA-256.
 *  `carried` is set when the PASS was judged at an earlier head that `resolvedHead` rebases; the caller records it. */
export function hasValidVisualPass(
  card: Raw,
  resolvedHead: string | null | undefined,
  source: VisualMergeSource | undefined,
  deps?: { readFile?: (p: string) => Buffer }
): VisualPass {
  const tip = str(resolvedHead).toLowerCase();
  if (!tip || !FULL_SHA_RE.test(tip)) {
    return { ok: false, reason: 'branch head is unreadable; cannot verify visual PASS' };
  }
  const v = visualVerdictOf(card);
  if (!v) return { ok: false, reason: `no visual PASS recorded for head ${tip.slice(0, 7)}` };
  if (v.verdict !== 'PASS') return { ok: false, reason: `visual verdict at ${tip.slice(0, 7)} is ${v.verdict}, not PASS` };
  const moved = v.head !== tip;
  const refusal = moved ? carryRefusal(v.head, tip, source) : null;
  if (refusal) {
    return { ok: false, ...refusal, reason: `visual PASS is for ${v.head.slice(0, 7)}, not current head ${tip.slice(0, 7)}: ${refusal.reason}` };
  }
  const digest = sha256File(v.imagePath, deps?.readFile);
  if (!digest || digest !== v.imageSha256) {
    return { ok: false, reason: `judged image ${v.imagePath} is missing or changed since Snivy judged it (SHA-256 mismatch)` };
  }
  if (!v.depicts) return { ok: false, reason: 'visual PASS does not say what the art depicts' };
  if (depictsObject(v.depicts)) {
    if (!v.reference) return { ok: false, reason: 'visual PASS has no reference image' };
    if (!v.blind || v.blind.head !== v.head) return { ok: false, reason: `visual PASS has no blind naming for head ${tip.slice(0, 7)}` };
    if (!blindAnswersPass(v.depicts, v.blind.answers, v.blind.need)) return { ok: false, reason: `blind naming ${quotedAnswers(v.blind.answers)} does not match ${v.depicts}` };
    if (sha256File(v.blind.imagePath, deps?.readFile) !== v.blind.imageSha256) return { ok: false, reason: `blind image ${v.blind.imagePath} is missing or changed since it was named` };
  }
  return { ok: true, verdict: v, ...(moved ? { carried: { from: v.head, to: tip } } : {}) };
}

/** Fixed instruction sent back to the worker when a visual card lacks a valid Snivy PASS at its current head. */
export function noVisualVerdictInstruction(cardId: string, head?: string | null, detail?: string): string {
  const headText = head ? ` ${head.slice(0, 7)}` : '';
  const detailText = detail ? ` (${detail})` : '';
  return `${cardId}: the harness cannot ask Lime or merge because there is no valid Snivy visual PASS for current head${headText}${detailText}. Capture a full still at this head, get Snivy's visual_verdict PASS on it, then send your done again. Art that depicts a thing also needs a player-size image of it alone and a real reference.`;
}
