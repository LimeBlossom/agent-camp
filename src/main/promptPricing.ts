// The Token cost the harness derives from a diff: rendered prompt and tool-description growth, and whether wake, mail or
// nudge code changed. harnessFfMerge.ts re-exports what other modules read.
import { defaultGit } from './harnessFfMergeRepo';
import { RENDER_PATHS, renderedPromptChars } from './promptRender';
import { cardBase } from './cardRange';
import type { TokensField } from '../shared/closeFields';

/** The rendered character delta of prompt and tool-description text on `branch` against its merge base with `target`
 *  (card 2200): what the models receive, rendered at both commits. Undefined when either commit cannot render. */
export function promptTextDelta(repo: string, target: string, branch: string, gitCmd = defaultGit): number | undefined {
  const base = cardBase(repo, target, `refs/heads/${branch}`, gitCmd);
  return base ? promptTextRangeDelta(repo, base, `refs/heads/${branch}`, gitCmd) : undefined;
}

/** The rendered prompt and tool-description character delta from `base` to `head` (two revs); undefined when either cannot render. */
export function promptTextRangeDelta(repo: string, base: string, head: string, gitCmd = defaultGit): number | undefined {
  const tip = gitCmd(repo, ['rev-parse', '--verify', `${head}^{commit}`]);
  if (tip.status !== 0 || !tip.stdout.trim()) return undefined;
  const was = renderedPromptChars(repo, base, gitCmd);
  if (was === undefined) return undefined;
  const now = renderedPromptChars(repo, tip.stdout.trim(), gitCmd);
  return now === undefined ? undefined : now - was;
}

/** True when the merge base renders Camp's prompts but `branch`'s tip does not: the head broke the prompt templates, so no delta can be priced (card loei0a). */
export function headBreaksPromptRender(repo: string, target: string, branch: string, gitCmd = defaultGit): boolean {
  const base = cardBase(repo, target, `refs/heads/${branch}`, gitCmd);
  const tip = gitCmd(repo, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  if (!base || tip.status !== 0 || !tip.stdout.trim()) return false;
  return renderedPromptChars(repo, base, gitCmd) !== undefined && renderedPromptChars(repo, tip.stdout.trim(), gitCmd) === undefined;
}

/** Source files whose change alters Camp's wakes, mail or nudges: the harness cannot price these from the diff, so the worker
 *  names payer and reason. The keyword may sit anywhere in a src path (a src/main/wake/ folder counts). */
export const WAKE_CODE_PATH = /(^|\/)src\/[^\n]*(wake|nudge|mail|inbox)[^\n]*\.tsx?$/i;

/** Functions that start or resume a session, send mail or send a nudge. A diff that adds or removes a line calling one of
 *  them changes Camp's wakes whatever file it sits in (hive.ts, index.ts, poolAssignment.ts), so the harness cannot price it.
 *  A test fails when a name here no longer exists in src, so a rename cannot silently empty the list. */
export const WAKE_CALL_NAMES: readonly string[] = [
  'startFresh',
  'startFreshIfFree',
  'spawnAgentCore',
  'spawnAgentProcess',
  'deliver',
  'deliverTaskRefusalMail',
  'deliverHire',
  'nudgeWorker',
  'sendTodoNudge',
  'runWorkerWakeBeat'
];

const WAKE_CALL = new RegExp(`\\b(?:${WAKE_CALL_NAMES.join('|')})\\s*\\(`);

/** Drops the comment text a single line shows: closed block comments, a trailing // comment, and an unclosed block
 *  comment's tail, all only outside quotes (// inside a string literal is text). A line that starts with * is kept (it may be code, and a JSDoc line naming a call only costs the worker
 *  a payer and reason), and a block comment's inner lines are not tracked. */
function stripLineComments(code: string): string {
  let out = '';
  let quote = '';
  let ambiguous = false; // a lone / or an open [ before: this may be a regex literal, where // or /* is not a comment
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < code.length) out += code[++i];
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c;
      out += c;
    } else if (ambiguous && c === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) {
      out += c; // fail safe: keep the text so a wake call after a regex-looking // or /* still counts
    } else if (c === '/' && code[i + 1] === '/') {
      break;
    } else if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end < 0) break;
      out += ' ';
      i = end + 1;
    } else {
      if (c === '[' || c === '/') ambiguous = true;
      out += c;
    }
  }
  return out;
}

/** True when an added or removed non-comment source line in `diff` (git diff output, any prefixes) calls a function in
 *  WAKE_CALL_NAMES. Each file's header runs from its `diff --git` line to its first hunk, so a content line whose text
 *  starts with ++ or -- is still content. */
export function diffTouchesWakeCalls(diff: string): boolean {
  let inHunk = false;
  return diff.split('\n').some((line) => {
    if (line.startsWith('diff --git ')) { inHunk = false; return false; }
    if (line.startsWith('@@')) { inHunk = true; return false; }
    if (!inHunk || (line[0] !== '+' && line[0] !== '-')) return false;
    return WAKE_CALL.test(stripLineComments(line.slice(1)));
  });
}

/** True when the branch's diff from `base` changes wake, mail or nudge code (by path or by a call line), or cannot be read:
 *  the harness cannot price such a diff, so it never renders it. */
export function diffChangesWakeCode(repo: string, base: string, head: string, gitCmd: typeof defaultGit): boolean {
  const names = gitCmd(repo, ['diff', '--name-only', base, head]);
  if (names.status !== 0) return true;
  if (names.stdout.split('\n').some((p) => WAKE_CODE_PATH.test(p.trim()))) return true;
  const body = gitCmd(repo, ['diff', '--no-prefix', '-U0', base, head, '--', 'src']);
  return body.status !== 0 || diffTouchesWakeCalls(body.stdout);
}

/** True when `branch` adds nothing Lime has not seen past the head her approval was last measured at: the head the merge
 *  review sent back (findingFixFrom), else the approved head. Nothing past it may grow prompt or tool-description text or
 *  change wake, mail or nudge code; what the approved head itself added she already saw. A rebased base is compared by its
 *  own delta against the target, so target changes do not count. Anything that cannot be read is not nothing. */
export function addsNothingPastApproval(repo: string, target: string, branch: string, approval: unknown, gitCmd = defaultGit): boolean {
  const a = approval && typeof approval === 'object' ? approval as { head?: unknown; findingFixFrom?: unknown } : {};
  const from = typeof a.findingFixFrom === 'string' && a.findingFixFrom ? a.findingFixFrom : typeof a.head === 'string' ? a.head : '';
  if (!from) return false;
  const one = (args: string[]): string => { const r = gitCmd(repo, args); return r.status === 0 ? r.stdout.trim() : ''; };
  const base = one(['rev-parse', '--verify', '-q', `${from}^{commit}`]);
  const tip = one(['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
  if (!base || !tip) return false;
  const startOf = (sha: string): string => cardBase(repo, target, sha, gitCmd) ?? '';
  const tipStart = startOf(tip);
  const fromStart = startOf(base);
  if (!tipStart || !fromStart) return false;
  // A start that moved means upstream commits sit between the two heads, by a rebase or a merge: compare each head's own delta.
  const onTop = tipStart === fromStart && gitCmd(repo, ['merge-base', '--is-ancestor', base, tip]).status === 0;
  const chars = (sha: string): number | undefined => (sha ? renderedPromptChars(repo, sha, gitCmd) : undefined);
  let growth: number | undefined;
  if (onTop) {
    const was = chars(base);
    const now = was === undefined ? undefined : chars(tip);
    growth = now === undefined || was === undefined ? undefined : now - was;
  } else {
    const nowBase = chars(tipStart);
    const now = nowBase === undefined ? undefined : chars(tip);
    const wasBase = now === undefined ? undefined : chars(fromStart);
    const was = wasBase === undefined ? undefined : chars(base);
    growth = [nowBase, now, wasBase, was].some((n) => n === undefined) ? undefined : (now! - nowBase!) - (was! - wasBase!);
  }
  if (growth === undefined || growth > 0) return false;
  const wakeFrom = onTop ? base : tipStart;
  return !!wakeFrom && !diffChangesWakeCode(repo, wakeFrom, branch, gitCmd);
}

/** True when the diff from `base` to `branch` touches a path the render reads (RENDER_PATHS: src of any type, resources, tsconfig),
 *  or cannot be read. A head that cannot render AND changes these may have broken the render itself, so its prompt growth is unmeasured. */
export function diffChangesRenderInputs(repo: string, base: string, branch: string, gitCmd = defaultGit): boolean {
  // --no-renames: a move out of src lists the deleted src path too, not only the new one.
  const names = gitCmd(repo, ['diff', '--name-only', '--no-renames', base, `refs/heads/${branch}`]);
  if (names.status !== 0) return true;
  return names.stdout.split('\n').map((p) => p.trim()).filter(Boolean)
    .some((p) => RENDER_PATHS.some((r) => p === r || p.startsWith(`${r}/`)));
}

/** True when `branch` cannot be priced because its render failed (measured undefined) while its merge base renders, through a
 *  change to what the render reads (any file under src or resources, package.json, tsconfig). A base that cannot render either
 *  is a repo or environment problem, not a hold. */
export function renderBrokenByBranch(repo: string, target: string, branch: string, measured: number | undefined, gitCmd = defaultGit): boolean {
  if (measured !== undefined) return false;
  const base = cardBase(repo, target, `refs/heads/${branch}`, gitCmd);
  if (!base || renderedPromptChars(repo, base, gitCmd) === undefined) return false;
  return diffChangesRenderInputs(repo, base, branch, gitCmd);
}

/** The Token cost the harness derives from `branch`'s diff against `target`: net from the measured prompt and tool-description
 *  delta, or undefined when the diff changes wake, mail or nudge code, by file name or by a line calling a session start, mail or nudge function (the worker supplies payer and reason then). */
export function deriveDiffTokens(repo: string, target: string, branch: string, gitCmd = defaultGit): TokensField | undefined {
  const base = cardBase(repo, target, `refs/heads/${branch}`, gitCmd);
  return base ? deriveRangeTokens(repo, base, `refs/heads/${branch}`, gitCmd) : undefined;
}

/** Reason text a harness-derived TokensField carries. */
const DERIVED_REASON = 'derived by the harness from the merge diff';

/** The derived Token cost of the diff from `base` to `head` (two revs, e.g. a merge's target tip before and after), or
 *  undefined when that diff changes wake, mail or nudge code or cannot render. */
export function deriveRangeTokens(repo: string, base: string, head: string, gitCmd = defaultGit): TokensField | undefined {
  if (diffChangesWakeCode(repo, base, head, gitCmd)) return undefined;
  const delta = promptTextRangeDelta(repo, base, head, gitCmd);
  if (delta === undefined) return undefined;
  const net = delta > 0 ? 'higher' : delta < 0 ? 'lower' : 'same';
  const chars = (n: number): string => `${Math.abs(n)} characters of prompt or tool-description text`;
  return {
    net,
    adds: delta > 0 ? `+${chars(delta)}` : 'no model turns, wakes, mails, nudges or prompt text',
    removes: delta < 0 ? `-${chars(delta)}` : 'nothing',
    payer: 'worker',
    reason: `${DERIVED_REASON}: prompt and tool-description text ${delta > 0 ? '+' : delta < 0 ? '-' : '\u00b1'}${Math.abs(delta)} characters, no wake, mail or nudge code changed`
  };
}

/** True when the card's tokens were derived by the harness rather than written by the worker. */
export function harnessDerivedTokens(tokens: unknown): boolean {
  const reason = (tokens as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === 'string' && reason.startsWith(DERIVED_REASON);
}
