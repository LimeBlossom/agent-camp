// Card 615: where a bug came from. A fix card records the commits that may have introduced it, each mapped through the
// merge links (card.merges) to the card, agent, model and step kind behind it; the root cause step confirms one.
// Record and report only: nothing here blocks or delays a fix card, and no prompt shows an agent who wrote what.
import { execFileSync } from 'node:child_process';
import { mergesOf } from './reviewVerdicts';

/** The root cause step's title (designReview.ts re-exports it). */
export const ROOT_CAUSE_STEP_TITLE = 'root cause';
/** A fix card lists at most this many origin candidates. */
export const MAX_ORIGIN_CANDIDATES = 8;
/** Only this many of the newest merge links are indexed: a commit older than that has a null card. */
export const ORIGIN_INDEX_LINKS = 150;
/** With no product file named, the newest commits on the target stand for "since the test last passed". */
export const ORIGIN_RECENT_COMMITS = 12;
/** The reason a worker's origin row gives when the origin is not a commit on the target. */
export const ORIGIN_UNKNOWN_PREFIX = /^pre-existing\/unknown\s*:\s*/i;
export const ORIGIN_UNAVAILABLE = 'ancestor check unavailable';

export interface OriginCandidate { sha: string; card: string | null; agent: string | null; model: string | null; stepKind: string | null }
export interface BugOrigin {
  candidates: OriginCandidate[];
  repo?: string;
  target?: string;
  declinedCard?: string;
  confirmed?: string;
  unknown?: string;
}
export interface MergeLinkRef { cardId: string; sha: string; repo: string; target: string }
export interface OriginGit {
  ancestors(repo: string, sha: string): string[];
  addedIn(repo: string, target: string, file: string): string | null;
  touching(repo: string, target: string, files: readonly string[]): string[];
  isAncestor(repo: string, sha: string, target: string): boolean;
  /** Source files a test file names (its requires and paths), so the lookup can follow the product code it exercises. */
  namedFiles?(repo: string, target: string, testFile: string): string[];
}
export interface CommitIndex { cardOf(sha: string): string | null }
export interface OriginCardInfo { agent: string | null; model: string | null; stepKind: string | null }

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}$/;
const GIT_EXIT_FALSE = 1;
const NAMED_SOURCE_RE = /\b(?:src|scripts)\/[\w./-]+\.(?:ts|tsx|cjs|mjs|js)\b/g;
const MAX_NAMED_FILES = 6;

function run(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, stdio: ['ignore', 'pipe', 'pipe'] });
}
const lines = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter((l) => SHA_RE.test(l));

export const defaultOriginGit: OriginGit = {
  ancestors: (repo, sha) => lines(run(repo, ['rev-list', sha])),
  addedIn: (repo, target, file) => lines(run(repo, ['log', '--diff-filter=A', '-n', '1', '--format=%H', target, '--', file]))[0] ?? null,
  touching: (repo, target, files) => lines(files.length > 1
    ? run(repo, ['log', '-n', String(MAX_ORIGIN_CANDIDATES * 2), '--format=%H', target, '--', ...files])
    : run(repo, ['log', '-n', String(ORIGIN_RECENT_COMMITS), '--format=%H', target])),
  namedFiles: (repo, target, testFile) => {
    const text = run(repo, ['show', `${target}:${testFile}`]);
    return [...new Set(text.match(NAMED_SOURCE_RE) ?? [])].slice(0, MAX_NAMED_FILES);
  },
  isAncestor: (repo, sha, target) => {
    try { run(repo, ['merge-base', '--is-ancestor', sha, target]); return true; } catch (e) {
      if ((e as { status?: number }).status === GIT_EXIT_FALSE) return false;
      throw e;
    }
  }
};

/** sha to card: a commit belongs to the link that holds it with the fewest ancestors (the earliest merge), so a later
 *  merge whose range contains an earlier card's commits does not take them. A commit in no link has no card. */
export function buildCommitIndex(links: readonly MergeLinkRef[], git: OriginGit): CommitIndex {
  const cache = new Map<string, string[]>();
  const ancestorsOf = (l: MergeLinkRef): string[] | null => {
    const key = l.repo + '\n' + l.sha;
    if (!cache.has(key)) { try { cache.set(key, git.ancestors(l.repo, l.sha)); } catch { return null; } }
    return cache.get(key) ?? null;
  };
  return {
    cardOf(sha: string): string | null {
      let best: { card: string; n: number } | null = null;
      for (const l of links) {
        const anc = ancestorsOf(l);
        if (!anc || !anc.includes(sha)) continue;
        if (!best || anc.length < best.n) best = { card: l.cardId, n: anc.length };
      }
      return best?.card ?? null;
    }
  };
}

export function originCandidates(o: { repo: string; target: string; testFile: string; productFiles: readonly string[]; git: OriginGit; index: CommitIndex; cardInfo: (cardId: string) => OriginCardInfo | null }): { candidates: OriginCandidate[] } {
  // The commit that added the test is a symptom: the commits that touched the code under test come first, and it follows.
  const shas: string[] = [];
  const added = o.git.addedIn(o.repo, o.target, o.testFile);
  for (const s of o.git.touching(o.repo, o.target, [o.testFile, ...o.productFiles])) if (s !== added && !shas.includes(s)) shas.push(s);
  if (added) shas.push(added);
  const candidates = shas.slice(0, MAX_ORIGIN_CANDIDATES).map((sha) => {
    const card = o.index.cardOf(sha);
    const info = card ? o.cardInfo(card) : null;
    return { sha, card, agent: info?.agent ?? null, model: info?.model ?? null, stepKind: info?.stepKind ?? null };
  });
  return { candidates };
}

/** The origin the harness files with a fix card; a failed lookup is unknown with its reason, never a refusal. */
export function lookupOrigin(o: { repo: string; target: string; testFile: string; productFiles?: readonly string[]; links: readonly MergeLinkRef[]; cardInfo: (cardId: string) => OriginCardInfo | null; git?: OriginGit }): BugOrigin {
  const git = o.git ?? defaultOriginGit;
  try {
    const links = o.links.filter((l) => l.repo === o.repo && l.target === o.target).slice(-ORIGIN_INDEX_LINKS);
    let productFiles = o.productFiles;
    if (!productFiles) { try { productFiles = git.namedFiles?.(o.repo, o.target, o.testFile) ?? []; } catch { productFiles = []; } }
    const { candidates } = originCandidates({ repo: o.repo, target: o.target, testFile: o.testFile, productFiles: productFiles ?? [], git, index: buildCommitIndex(links, git), cardInfo: o.cardInfo });
    return { candidates, repo: o.repo, target: o.target };
  } catch (e) {
    return { candidates: [], unknown: `origin lookup failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
  }
}

export interface OriginRowPlan { refusal?: string; confirmed?: string; unknown?: string }
/** Reads the origin row of a root cause table. A table with no origin row is refused; an origin that is not a commit on
 *  the target is refused; an unknown origin or a git that cannot answer is recorded as unknown, never refused. */
export function planOriginRow(rows: ReadonlyArray<{ state: string; path: string }>, origin: BugOrigin, git: OriginGit): OriginRowPlan {
  const row = rows.find((r) => /^origin/i.test(r.state.trim().replace(/^[`*\s]+/, '')));
  if (!row) return { refusal: 'stepDone refused: the root cause table needs an origin row (State starts with "origin"; Path = the full sha of the commit that introduced the cause, or "pre-existing/unknown: <reason>")' };
  const path = row.path.trim().replace(/^`+|`+$/g, '').trim();
  const un = ORIGIN_UNKNOWN_PREFIX.exec(path);
  if (un) return { unknown: path.slice(un[0].length).trim() || 'pre-existing/unknown' };
  if (!SHA_RE.test(path.toLowerCase())) return { refusal: 'stepDone refused: the origin row Path must be the full 40 character sha of a commit on the target, or "pre-existing/unknown: <reason>"' };
  if (!origin.repo || !origin.target) return { unknown: ORIGIN_UNAVAILABLE };
  try {
    if (!git.isAncestor(origin.repo, path.toLowerCase(), origin.target)) return { refusal: `stepDone refused: the origin commit ${path.slice(0, 8)} is not on the target (${origin.target}); name a commit that landed there, or "pre-existing/unknown: <reason>"` };
  } catch { return { unknown: ORIGIN_UNAVAILABLE }; }
  return { confirmed: path.toLowerCase() };
}

/** The card's origin with the row's verdict applied: confirmed XOR unknown, the other cleared. */
export function applyOriginPlan(origin: BugOrigin, plan: OriginRowPlan): BugOrigin {
  const { confirmed: _c, unknown: _u, ...rest } = origin;
  return plan.confirmed !== undefined ? { ...rest, confirmed: plan.confirmed } : { ...rest, unknown: plan.unknown ?? 'unknown' };
}

/** The merge links a ledger holds: one per merged range of a card. */
export function mergeLinksOf(ledger: ReadonlyArray<{ id: string } | null | undefined>): MergeLinkRef[] {
  const out: MergeLinkRef[] = [];
  for (const c of ledger) if (c && typeof c === 'object') for (const l of mergesOf(c as unknown as Record<string, unknown>)) out.push({ cardId: c.id, sha: l.sha, repo: l.repo, target: l.target });
  return out;
}

/** The agent from the card's assignee; the model and step kind from the card's last model-pick row of the log. */
export function cardInfoFrom(ledger: ReadonlyArray<{ id: string } | null | undefined>, logText: string): (cardId: string) => OriginCardInfo | null {
  return (cardId) => {
    const card = ledger.find((c) => !!c && c.id === cardId) as { assignee?: unknown } | undefined;
    let model: string | null = null;
    let stepKind: string | null = null;
    const rows = logText.split('\n');
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!rows[i].includes('"model-pick"') || !rows[i].includes(cardId)) continue;
      try {
        const row = JSON.parse(rows[i]) as { kind?: string; card?: string; chosen?: unknown; step?: { kind?: unknown } };
        if (row.kind !== 'model-pick' || row.card !== cardId) continue;
        model = typeof row.chosen === 'string' ? row.chosen : null;
        stepKind = typeof row.step?.kind === 'string' ? row.step.kind : null;
        break;
      } catch { /* a cut row */ }
    }
    return { agent: typeof card?.assignee === 'string' ? card.assignee : null, model, stepKind };
  };
}

/** A confirmed commit that was not among the filed candidates, mapped through the commit index like a candidate. */
export function resolveOrigin(sha: string, index: CommitIndex, cardInfo: (cardId: string) => OriginCardInfo | null): OriginCandidate {
  const card = index.cardOf(sha);
  const info = card ? cardInfo(card) : null;
  return { sha, card, agent: info?.agent ?? null, model: info?.model ?? null, stepKind: info?.stepKind ?? null };
}
