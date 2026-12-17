/**
 * Card 2506: the jailed Boss has no github.com route and no GH_TOKEN. It asks Camp main to push a
 * branch (the push_branch tool, or the merge tool's own push); main checks the request here and
 * pushes with its own credentials, never forced.
 */
import { realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { githubOwnerOf } from './bossJail';
import { cleanGitEnv } from './suiteNode';
import { pushTarget, type PushOutcome } from './pushTarget';

export const BOSS_PUSH_ACT = 'push-branch';

/** A plain branch name: no leading dash, no refspec or revision syntax. */
const BRANCH_NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/** `card`: the card the push belongs to; a refused or failed push files its ASK ME there. */
export interface BossPushRequest { repo: string; branch: string; card?: string }
export interface BossPushScope { repos: readonly string[]; owners: readonly string[] }
export type BossPushResult = { ok: true; push: PushOutcome['push'] } | { ok: false; error: string };

export function validateBossPush(sender: string, godId: string | null, body: unknown): { ok: true; request: BossPushRequest } | { ok: false; error: string } {
  if (!godId || sender !== godId) return { ok: false, error: 'push-branch is for the Boss only.' };
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const repo = typeof b.repo === 'string' ? b.repo.trim() : '';
  const branch = typeof b.branch === 'string' ? b.branch.trim() : '';
  if (!repo || !branch) return { ok: false, error: 'push-branch needs repo and branch.' };
  const card = typeof b.card === 'string' ? b.card.trim() : '';
  return { ok: true, request: { repo, branch, ...(card ? { card } : {}) } };
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

export function runBossPush(req: BossPushRequest, scope: BossPushScope, deps: { push?: (repo: string, branch: string) => PushOutcome } = {}): BossPushResult {
  if (!BRANCH_NAME.test(req.branch) || req.branch.includes('..') || req.branch.endsWith('/') || req.branch.endsWith('.lock')) {
    return { ok: false, error: `Refused: "${req.branch}" is not a plain branch name.` };
  }
  const repo = real(req.repo);
  if (!scope.repos.some((r) => real(r) === repo)) return { ok: false, error: `Refused: ${req.repo} is not a Boss push repo (outside the push scope).` };
  const git = (...a: string[]) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8', env: cleanGitEnv() });
  const remote = git('config', '--get', `branch.${req.branch}.remote`).stdout.trim();
  if (!remote) return { ok: true, push: 'no-upstream' };
  const urls = git('remote', 'get-url', '--push', '--all', remote);
  const list = urls.status === 0 ? urls.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  if (!list.length) return { ok: false, error: `Refused: the push URL of remote ${remote} could not be read.` };
  const owners = new Set(scope.owners.map((o) => String(o).toLowerCase()));
  for (const u of list) {
    const owner = githubOwnerOf(u);
    if (!owner || !owners.has(owner)) return { ok: false, error: `Refused: the owner of push URL ${u} is not an approved GitHub owner.` };
  }
  const out = (deps.push ?? pushTarget)(repo, req.branch);
  return out.push === 'failed' ? { ok: false, error: out.pushError ?? 'git push failed' } : { ok: true, push: out.push };
}
