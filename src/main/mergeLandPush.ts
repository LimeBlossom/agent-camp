/** Card 2232: every merge route lands its target through this one helper: push it (never forced), log it, and on a
 *  failed push keep the local merge and file one ASK ME for Lime with the push error. Timeout and
 *  GIT_TERMINAL_PROMPT=0 belong to pushTarget (card 2225). */

import { pushTarget } from './pushTarget';
import type { RuleSkipRow } from './ruleCheck';
import { syncTargetWithUpstream, type TargetHeld } from './targetUpstream';

export const LAND_ROUTES = ['auto-merge', 'close', 'small-batch', 'approved-merge', 'review-passed', 'held-done', 'merge-tool'] as const;
export type LandRoute = typeof LAND_ROUTES[number];
export type LandState = 'pushed' | 'no-upstream' | 'push-failed';

export interface LandRequest { route: string; repo: string; target: string; head: string; cardId?: string;
  /** Fetch the upstream to size a rejected push. Only the merge child sets it; Camp main reads cached refs. */
  fetch?: boolean }
export interface LandDeps {
  /** Files an ASK ME decision for Lime. */
  ask: (question: string, cardId?: string, land?: LandScope) => void;
  /** Card 491: a failed push is the target's exception (diverged, or figures unknown when the fetch fails); when set, it replaces the ASK ME. */
  held?: (h: TargetHeld) => boolean;
  log: (entry: { kind: 'land-push'; route: string; repo: string; target: string; head: string; state: LandState; pushError?: string; id?: string } | RuleSkipRow) => void;
}
/** The repo and target a push failure belongs to; a later push of the same pair clears its Boss-mail dedupe. */
export interface LandScope { repo: string; target: string }
export interface LandOutcome { state: LandState; pushError?: string }

/** The note a merge route writes on the card in place of "Nothing pushed.". */
export function landNote(o: LandOutcome, target: string): string {
  if (o.state === 'pushed') return `Pushed ${target} to its upstream.`;
  if (o.state === 'no-upstream') return `No upstream for ${target}, local only.`;
  return `Push of ${target} failed (an ASK ME was filed for Lime): ${o.pushError ?? 'unknown error'}`;
}

export function landAndPush(req: LandRequest, deps: LandDeps): LandOutcome {
  if (!(LAND_ROUTES as readonly string[]).includes(req.route)) throw new Error(`landAndPush: unknown route "${req.route}"`);
  const pushed = pushTarget(req.repo, req.target);
  const state: LandState = pushed.push === 'failed' ? 'push-failed' : pushed.push;
  const out: LandOutcome = { state, ...(pushed.pushError ? { pushError: pushed.pushError } : {}) };
  deps.log({ kind: 'land-push', route: req.route, repo: req.repo, target: req.target, head: req.head, state, ...(out.pushError ? { pushError: out.pushError } : {}), ...(req.cardId ? { id: req.cardId } : {}) });
  let handedToBoss = false;
  if (state === 'push-failed' && deps.held) {
    const sync = syncTargetWithUpstream(req.repo, req.target, req.fetch === true);
    const fetchFailed = sync.state === 'fetch-failed';
    const diverged = sync.state === 'diverged';
    // A rejection with the target merely ahead (a hook, auth, a protected branch) is Lime's ASK ME alone; the Boss hears of a diverged target or one whose figures are unknown.
    const handled = !diverged && !fetchFailed ? false : deps.held({ repo: req.repo, target: req.target, kind: diverged ? 'diverged' : 'push-failed', ahead: fetchFailed ? null : sync.ahead, behind: fetchFailed ? null : sync.behind, upstreamSha: sync.upstreamSha });
    // The ASK ME is skipped only when the Boss really has the diverged exception (a failed send keeps it).
    handedToBoss = diverged && handled;
  }
  if (state === 'push-failed' && !handedToBoss) {
    deps.ask([
      `Camp merged ${req.head.slice(0, 8)} into ${req.target} (route ${req.route}${req.cardId ? `, card ${req.cardId}` : ''}) but the push failed, so the merge sits local only.`,
      '', 'Push error:', '', out.pushError ?? '', '',
      `The merge was kept and nothing was forced. Fix the upstream, then push ${req.target} yourself, or tell the Boss to.`
    ].join('\n'), req.cardId, { repo: req.repo, target: req.target });
  }
  return out;
}
