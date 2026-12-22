/**
 * Harness-owned visual verdict record (card 650): ties Snivy's PASS/FAIL to the exact
 * branch head commit and judged image SHA-256, voids it on Lime non-approval, rework, or
 * head movement, and gates merge asks and done-with-merge on visual cards.
 * Runs under plain node: no electron.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isArtCard } from '../shared/workKind';
import { approveAsked } from '../shared/approveAsked';
import { approvalSourceOf } from './bossHoldRouting';

export const VISUAL_VERDICT_ACT = 'visual-verdict';

export interface VisualVerdict {
  verdict: 'PASS' | 'FAIL';
  by: string;
  head: string;
  imagePath: string;
  imageSha256: string;
  at: string;
  question: string;
}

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
const VISUAL_ASK_MEDIA_RE = /!\[[^\]]*\]\([^)]+\)|(?:^|[\s`("'\[])\/[^\s`)"'\]<>]+\.(?:png|jpe?g|webp|mp4|webm)(?=$|[\s`)"'\].,;:])/i;

/** Player-visible asset paths whose diff makes a code card require a visual verdict (coordinating with card 644). */
export const PLAYER_VISIBLE_ASSET_RE = /(?:^|\/)(?:Assets\/.*\.(?:png|jpe?g|psd|mat|prefab|unity|shader|shadergraph|vfx|anim|controller|fbx|glb|gltf)|StreamingAssets\/.*\.(?:png|jpe?g|webp|mp4|webm))$/i;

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
export function visualVerdictRequest(body: unknown):
  | { ok: true; id: string; verdict: 'PASS' | 'FAIL'; head: string; imagePath: string; question: string }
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
  return { ok: true, id, verdict, head, imagePath, question };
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
  return { verdict, by, head, imagePath, imageSha256, at, question };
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

/** True when any humanQA entry on the card embedded an image or video ask. */
export function cardHasPriorImageAsk(card: Raw): boolean {
  if (!Array.isArray(card.humanQA)) return false;
  return card.humanQA.some((e) => isRaw(e) && typeof e.q === 'string' && VISUAL_ASK_MEDIA_RE.test(e.q));
}

/** True when a Lime ask `q` on `task` is a visual ask or merge-approval ask (so a non-approval answer voids visualVerdict).
 *  Unrelated non-visual questions return false and preserve visualVerdict. */
export function isVisualOrMergeAsk(task: Raw, q: string): boolean {
  if (approveAsked(task, q)) return true;
  if (isRaw(task.approveAction) && task.approveAction.q === q) return true;
  if (isRaw(task.spentApproveAction) && task.spentApproveAction.q === q) return true;
  return VISUAL_ASK_MEDIA_RE.test(q);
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

/** Check whether `card` holds a valid Snivy PASS for `resolvedHead` whose judged image still matches its recorded SHA-256. */
export function hasValidVisualPass(
  card: Raw,
  resolvedHead: string | null | undefined,
  deps?: { readFile?: (p: string) => Buffer }
): { ok: true; verdict: VisualVerdict } | { ok: false; reason: string } {
  const tip = str(resolvedHead).toLowerCase();
  if (!tip || !FULL_SHA_RE.test(tip)) {
    return { ok: false, reason: 'branch head is unreadable; cannot verify visual PASS' };
  }
  const v = visualVerdictOf(card);
  if (!v) return { ok: false, reason: `no visual PASS recorded for head ${tip.slice(0, 7)}` };
  if (v.verdict !== 'PASS') return { ok: false, reason: `visual verdict at ${tip.slice(0, 7)} is ${v.verdict}, not PASS` };
  if (v.head !== tip) return { ok: false, reason: `visual PASS is for ${v.head.slice(0, 7)}, not current head ${tip.slice(0, 7)}` };
  const digest = sha256File(v.imagePath, deps?.readFile);
  if (!digest || digest !== v.imageSha256) {
    return { ok: false, reason: `judged image ${v.imagePath} is missing or changed since Snivy judged it (SHA-256 mismatch)` };
  }
  return { ok: true, verdict: v };
}

/** Fixed instruction sent back to the worker when a visual card lacks a valid Snivy PASS at its current head. */
export function noVisualVerdictInstruction(cardId: string, head?: string | null, detail?: string): string {
  const headText = head ? ` ${head.slice(0, 7)}` : '';
  const detailText = detail ? ` (${detail})` : '';
  return `${cardId}: the harness cannot ask Lime or merge because there is no valid Snivy visual PASS for current head${headText}${detailText}. Capture a full still at this head, get Snivy's visual_verdict PASS on it, then send your done again.`;
}
