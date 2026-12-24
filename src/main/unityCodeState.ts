/** The state of a checkout's code: HEAD plus a digest of what differs from it. Two equal states
 *  build the same picture. Null when git cannot say in time. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

/** code is null when git did not run to an exit (missing, timed out, output too large). */
export type GitRun = (cwd: string, args: string[], input?: string) => Promise<{ code: number | null; stdout: string }>;

export const UNITY_CAPTURE_GIT_TIMEOUT_SEC_DEFAULT = 20;
const MAX_BUFFER = 64 * 1024 * 1024;
const UNTRACKED_MAX_FILES = 2000;

// The repo is agent-writable and this runs outside its jail: no fsmonitor, external diff, textconv or filter program.
export function gitRunner(timeoutSec: number = UNITY_CAPTURE_GIT_TIMEOUT_SEC_DEFAULT): GitRun {
  return (cwd, args, input) => new Promise((resolve) => {
    const child = execFile('git', ['-c', 'core.fsmonitor=false', '-C', cwd, ...args], { timeout: timeoutSec * 1000, maxBuffer: MAX_BUFFER, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout) => {
      const code = !err ? 0 : typeof err.code === 'number' && !err.killed ? err.code : null;
      resolve({ code, stdout: String(stdout) });
    });
    child.stdin?.on('error', () => { /* git exited first: its code says why */ });
    child.stdin?.end(input ?? '');
  });
}

export async function codeStateOf(projectReal: string, git: GitRun = gitRunner()): Promise<string | null> {
  const [head, diff, others] = await Promise.all([
    git(projectReal, ['rev-parse', 'HEAD']),
    git(projectReal, ['diff', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv']),
    git(projectReal, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', ':/'])
  ]);
  if (head.code !== 0 || diff.code !== 0 || others.code !== 0) return null;
  const paths = others.stdout.split('\0').filter(Boolean).sort();
  let blobs = '';
  if (paths.length > UNTRACKED_MAX_FILES) return null;
  // A nested repo is listed as a folder, which hash-object rejects: only its name counts.
  const files = paths.filter((p) => !p.endsWith('/'));
  if (files.length) {
    const top = await git(projectReal, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) return null;
    const hashed = await git(top.stdout.trim(), ['hash-object', '--no-filters', '--stdin-paths'], files.join('\n') + '\n');
    if (hashed.code !== 0) return null;
    blobs = hashed.stdout;
  }
  const sha = head.stdout.trim();
  if (!diff.stdout && !paths.length) return sha;
  return `${sha}+${createHash('sha256').update(diff.stdout).update('\0').update(paths.join('\0')).update('\0').update(blobs).digest('hex').slice(0, 16)}`;
}