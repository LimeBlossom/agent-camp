/** Card 491: a merge target may not drift from its upstream unnoticed. Before a card is rebased onto a target, the target is
 *  fetched and compared with its upstream: strictly behind is fast-forwarded (never forced, never rewritten), diverged or a
 *  dirty checkout that cannot take the fast-forward is held with a named reason, and an unreachable remote holds a card whose
 *  last logged state was already held. The Boss hears one mail per held episode; the episode state lives in the log. */

import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from './suiteNode';

export const TARGET_UPSTREAM_KIND = 'target-upstream-sync';
const FETCH_TIMEOUT_MS = 120000;
const GIT_TIMEOUT_MS = 60000;
const RAW_COUNT_PARTS = 2;

export type TargetSyncState = 'no-upstream' | 'in-sync' | 'ahead' | 'fast-forwarded' | 'ff-blocked' | 'diverged' | 'fetch-failed';
export type HeldKind = 'diverged' | 'ff-blocked' | 'push-failed';
export interface TargetSync { state: TargetSyncState; ahead: number; behind: number; reason?: string; upstreamSha?: string }
export interface TargetHeld { repo: string; target: string; kind: HeldKind; ahead: number | null; behind: number | null; upstreamSha?: string }
/** One log row per sync verdict that matters for an episode (held states and the row that ends them). */
export interface TargetUpstreamRow { kind: typeof TARGET_UPSTREAM_KIND; repo: string; target: string; state: string; ahead: number | null; behind: number | null; upstreamSha?: string }
export interface UpstreamGateDeps { lastRow: () => TargetUpstreamRow | undefined; log?: (row: TargetUpstreamRow) => void }
export interface UpstreamGate { proceed: boolean; reason?: string; held?: TargetHeld; state: TargetSyncState }
export interface HeldMailDeps {
  lastRow: () => TargetUpstreamRow | undefined;
  /** Mails the Boss; throws when the mail did not go. */
  send: (text: string) => void;
  log: (row: TargetUpstreamRow) => void;
}

const HELD_STATES: readonly string[] = ['diverged', 'ff-blocked', 'push-failed'];

function git(repo: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: timeoutMs, env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: '0' } });
  return { status: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: ((r.stderr || r.stdout) ?? '').trim() };
}

/** The worktree (main or linked) that has the target checked out, or undefined when none does. */
function checkoutPathOf(repo: string, target: string): string | undefined {
  const out = git(repo, ['worktree', 'list', '--porcelain']).stdout;
  let path: string | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${target}` && path) return path;
  }
  return undefined;
}

/** Fetch the target's upstream and bring the local target to it when it is strictly behind. Never forces, never rewrites. */
/** `fetch: false` reads the refs already on disk (no network), for callers on Camp's main process. */
export function syncTargetWithUpstream(repo: string, target: string, fetch = true): TargetSync {
  const remote = git(repo, ['config', `branch.${target}.remote`]).stdout;
  const mergeRef = git(repo, ['config', `branch.${target}.merge`]).stdout;
  if (!remote || !mergeRef) return { state: 'no-upstream', ahead: 0, behind: 0 };
  const shortName = mergeRef.replace(/^refs\/heads\//, '');
  const fetched = fetch ? git(repo, ['fetch', '-q', remote], FETCH_TIMEOUT_MS) : { status: 0, stderr: '' };
  if (fetched.status !== 0) return { state: 'fetch-failed', ahead: 0, behind: 0, reason: `upstream unreachable: ${fetched.stderr || 'git fetch failed'}` };
  const upstreamRef = `refs/remotes/${remote}/${shortName}`;
  const upstreamSha = git(repo, ['rev-parse', '--verify', '-q', upstreamRef]).stdout;
  if (!upstreamSha) return { state: 'no-upstream', ahead: 0, behind: 0 };
  const counts = git(repo, ['rev-list', '--left-right', '--count', `refs/heads/${target}...${upstreamRef}`]).stdout.split(/\s+/).map(Number);
  if (counts.length !== RAW_COUNT_PARTS || counts.some((n) => !Number.isFinite(n))) return { state: 'fetch-failed', ahead: 0, behind: 0, reason: `could not count ${target} against its upstream` };
  const [ahead, behind] = counts;
  if (ahead > 0 && behind > 0) return { state: 'diverged', ahead, behind, upstreamSha, reason: `target diverged from upstream: ${ahead} ahead / ${behind} behind` };
  if (ahead > 0) return { state: 'ahead', ahead, behind, upstreamSha };
  if (behind === 0) return { state: 'in-sync', ahead, behind, upstreamSha };
  const where = checkoutPathOf(repo, target);
  const moved = where
    ? git(where, ['merge', '--ff-only', '-q', upstreamRef])
    : git(repo, ['update-ref', `refs/heads/${target}`, upstreamSha, git(repo, ['rev-parse', `refs/heads/${target}`]).stdout]);
  if (moved.status !== 0) return { state: 'ff-blocked', ahead, behind, upstreamSha, reason: `target ${target} is behind its upstream and cannot fast-forward: ${moved.stderr}` };
  return { state: 'fast-forwarded', ahead, behind, upstreamSha };
}

/** The gate before a card is rebased onto a target: proceed, or hold with the named reason. An unreachable remote releases
 *  a target only when its last logged state was not held. */
export function gateTargetUpstream(repo: string, target: string, deps: UpstreamGateDeps, opts: { fetch?: boolean } = {}): UpstreamGate {
  const fetch = opts.fetch !== false;
  const sync = syncTargetWithUpstream(repo, target, fetch);
  const prior = deps.lastRow();
  const priorHeld = prior !== undefined && HELD_STATES.includes(prior.state);
  if (sync.state === 'diverged' || sync.state === 'ff-blocked') {
    const held: TargetHeld = { repo, target, kind: sync.state, ahead: sync.ahead, behind: sync.behind, upstreamSha: sync.upstreamSha };
    return { proceed: false, state: sync.state, reason: sync.reason, held };
  }
  if (sync.state === 'fetch-failed') {
    if (priorHeld && prior) {
      const held: TargetHeld = { repo, target, kind: prior.state as HeldKind, ahead: prior.ahead, behind: prior.behind, upstreamSha: prior.upstreamSha };
      return { proceed: false, state: sync.state, reason: `upstream unreachable; ${target} was ${prior.state} at the last fetch`, held };
    }
    return { proceed: true, state: sync.state, reason: sync.reason };
  }
  // Only a real fetch ends an episode; a read of cached refs cannot say the target is clean.
  if (fetch && priorHeld && deps.log) deps.log({ kind: TARGET_UPSTREAM_KIND, repo, target, state: sync.state, ahead: sync.ahead, behind: sync.behind, upstreamSha: sync.upstreamSha });
  return { proceed: true, state: sync.state };
}

/** Mails the Boss once per held episode: the episode key is repo, target, state, figures and upstream sha. The mail goes
 *  first and the row after it, so a failed send leaves no row and the next pass retries. */
export function reportTargetHeld(held: TargetHeld, deps: HeldMailDeps): { mailed: boolean; handled: boolean } {
  const { repo, target } = held;
  const key = (state: string, ahead: number | null, behind: number | null, sha?: string) => [state, ahead, behind, sha ?? ''].join('|');
  const prior = deps.lastRow();
  if (prior && prior.kind === TARGET_UPSTREAM_KIND && prior.repo === repo && prior.target === target
    && key(prior.state, prior.ahead, prior.behind, prior.upstreamSha) === key(held.kind, held.ahead, held.behind, held.upstreamSha)) return { mailed: false, handled: true };
  const figures = held.ahead === null || held.behind === null ? 'figures unknown' : `${held.ahead} ahead / ${held.behind} behind`;
  const text = `Camp merge target ${target} in ${repo} is ${held.kind} from its upstream (${figures}). Merges onto it are held. Nothing was forced or rewritten; reconcile it by hand.`;
  try { deps.send(text); } catch { return { mailed: false, handled: false }; }
  deps.log({ kind: TARGET_UPSTREAM_KIND, repo, target, state: held.kind, ahead: held.ahead, behind: held.behind, upstreamSha: held.upstreamSha });
  return { mailed: true, handled: true };
}
