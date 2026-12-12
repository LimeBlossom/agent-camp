/** The one non-forced push of a landed target, shared by the merge tool and the approved merge. */

import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from './suiteNode';

/** Camp's main process runs this synchronously, so a hung remote must end the push rather than freeze the app. */
export const PUSH_TIMEOUT_MS = 60_000;

export interface PushOutcome {
  push: 'pushed' | 'no-upstream' | 'failed';
  pushError?: string;
}

/** Pushes `target` to its configured upstream, never forced. No upstream means no push. */
export function pushTarget(repo: string, target: string, timeoutMs: number = PUSH_TIMEOUT_MS): PushOutcome {
  const remote = spawnSync('git', ['-C', repo, 'config', `branch.${target}.remote`], { encoding: 'utf8' }).stdout.trim();
  const mergeRef = spawnSync('git', ['-C', repo, 'config', `branch.${target}.merge`], { encoding: 'utf8' }).stdout.trim();
  if (!remote || !mergeRef) return { push: 'no-upstream' };
  const pushRes = spawnSync('git', ['-C', repo, 'push', remote, `refs/heads/${target}:${mergeRef}`], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: '0' }
  });
  if (pushRes.error) return { push: 'failed', pushError: `git push did not finish within ${timeoutMs} ms: ${pushRes.error.message}` };
  if (pushRes.status !== 0) return { push: 'failed', pushError: (pushRes.stderr || pushRes.stdout).trim() };
  return { push: 'pushed' };
}
