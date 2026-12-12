type GitResult = { status: number | null; stdout: string; stderr: string };

const RACE = /bad object worktrees\//;
const ATTEMPTS = 6;
const sleepMs = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Runs a git command that scans every ref (fetch's connectivity check does). While another process runs `git worktree add`
 *  or `remove` in the same repo, git reads that worktree's half-written HEAD and fails with "bad object worktrees/<name>/HEAD".
 *  Nothing in the repo is wrong and the scan passes once the worktree is whole, so only that signature is run again. */
export function runThroughWorktreeRace<T extends GitResult>(run: () => T, pause: (ms: number) => void = sleepMs): T {
  let res = run();
  for (let attempt = 1; attempt < ATTEMPTS && res.status !== 0 && RACE.test(`${res.stderr}\n${res.stdout}`); attempt++) {
    pause(50 * attempt);
    res = run();
  }
  return res;
}
