import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** One host-wide lock so two full Camp suites never run at once, whoever starts them: the merge gate or a worker's
 *  tools/run-suite.cjs. It is an exclusive flock(1) on one fixed file, held by a helper process, so the kernel frees it
 *  when the holder dies (SIGKILL included) and it reaches across the jails' PID namespaces. */

/** A measured full suite beside a gate run took 194-240 s; past this the taker runs unlocked and says so. */
export const SUITE_LOCK_WAIT_MS = 5 * 60 * 1000;
/** A wait shorter than this is not worth a log line or a notice. */
export const SUITE_LOCK_NOTICE_MS = 1000;
/** CAMP_SUITE_LOCK value that turns the lock off. A lock holder sets it for the suite it starts, which the lock already covers. */
export const SUITE_LOCK_OFF = 'off';
const HELD_MARK = 'held\n';
const ABORTED = 'the suite lock wait was aborted';

export interface SuiteLock {
  /** False when the lock is off, could not be taken, or the wait ran out: the suite then runs unlocked. */
  held: boolean;
  waitedMs: number;
  release: () => void;
}

/** The lock file: CAMP_SUITE_LOCK when it names one, none inside a test run (a suite nested in a test must not wait on
 *  the suite that runs it), else one file under the home folder, which every jail sees at the same path. The home is
 *  the env's HOME: a caller that loaded test-support/load-ts.cjs has a throwaway process home and passes its launch one. */
export function suiteLockFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.CAMP_SUITE_LOCK;
  if (named === SUITE_LOCK_OFF) return null;
  if (named) return named;
  if (env.NODE_TEST_CONTEXT) return null;
  return join(env.HOME || homedir(), '.cache', 'camp-suite.lock');
}

export function acquireSuiteLock(o: { env?: NodeJS.ProcessEnv; waitMs?: number; signal?: AbortSignal } = {}): Promise<SuiteLock> {
  const file = suiteLockFile(o.env ?? process.env);
  if (!file) return Promise.resolve({ held: false, waitedMs: 0, release: () => undefined });
  if (o.signal?.aborted) return Promise.reject(new Error(ABORTED));
  // Home is read-only inside a jail, so creating can fail there: flock still locks a file that exists.
  try { mkdirSync(dirname(file), { recursive: true }); closeSync(openSync(file, 'a')); } catch { /* flock decides */ }
  const started = Date.now();
  return new Promise<SuiteLock>((resolve, reject) => {
    // flock starts cat only once it holds the lock, and cat ends when this process closes the pipe or dies.
    const helper = spawn('flock', ['-x', file, 'cat'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let settled = false;
    const stop = (): void => { helper.stdin.destroy(); helper.stdout.destroy(); helper.kill('SIGKILL'); };
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const failOpen = (): void => { if (settle()) { stop(); resolve({ held: false, waitedMs: Date.now() - started, release: () => undefined }); } };
    const onAbort = (): void => { if (settle()) { stop(); reject(new Error(ABORTED)); } };
    const timer = setTimeout(failOpen, o.waitMs ?? SUITE_LOCK_WAIT_MS);
    o.signal?.addEventListener('abort', onAbort, { once: true });
    helper.on('error', failOpen);
    helper.on('exit', failOpen);
    helper.stdin.on('error', () => undefined);
    helper.stdout.once('data', () => {
      if (!settle()) return;
      // A holder that forgets to release must still be able to exit, which frees the lock.
      helper.unref();
      for (const stream of [helper.stdin, helper.stdout]) (stream as unknown as { unref?: () => void }).unref?.();
      let released = false;
      resolve({ held: true, waitedMs: Date.now() - started, release: () => { if (!released) { released = true; stop(); } } });
    });
    helper.stdin.write(HELD_MARK);
  });
}
