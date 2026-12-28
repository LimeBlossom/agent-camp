/** The one non-forced push of a landed target, shared by the merge tool and the approved merge. */

import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from './suiteNode';

/** Camp's main process runs this synchronously, so a hung remote must end the push rather than freeze the app. */
export const PUSH_TIMEOUT_MS = 60_000;

export interface PushOutcome {
  push: 'pushed' | 'no-upstream' | 'failed';
  pushError?: string;
}

const LOCK_REFUSAL = /cannot lock ref '([^']+)': is at ([0-9a-f]{40,64}) but expected/gi;

/** The commit a refused push says `ref` already holds on the remote: another push moved it first. */
export function remoteAlreadyAt(output: string, ref: string): string | undefined {
  return [...output.matchAll(LOCK_REFUSAL)].find((m) => m[1] === ref)?.[2].toLowerCase();
}

function tipOf(repo: string, branch: string): string {
  return (spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' }).stdout ?? '').trim();
}

/** Pushes `target` to its configured upstream, never forced. No upstream means no push. */
export function pushTarget(repo: string, target: string, timeoutMs: number = PUSH_TIMEOUT_MS): PushOutcome {
  const remote = spawnSync('git', ['-C', repo, 'config', `branch.${target}.remote`], { encoding: 'utf8' }).stdout.trim();
  const mergeRef = spawnSync('git', ['-C', repo, 'config', `branch.${target}.merge`], { encoding: 'utf8' }).stdout.trim();
  if (!remote || !mergeRef) return { push: 'no-upstream' };
  const tip = tipOf(repo, target);
  const pushRes = spawnSync('git', ['-C', repo, 'push', remote, `refs/heads/${target}:${mergeRef}`], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: '0' }
  });
  if (pushRes.error) return { push: 'failed', pushError: `git push did not finish within ${timeoutMs} ms: ${pushRes.error.message}` };
  if (pushRes.status !== 0) {
    const pushError = (pushRes.stderr || pushRes.stdout).trim();
    // The tip is read again: a commit that landed locally during the push is not on the remote.
    if (tip && remoteAlreadyAt(pushError, mergeRef) === tip && tipOf(repo, target) === tip) return { push: 'pushed' };
    return { push: 'failed', pushError };
  }
  return { push: 'pushed' };
}
