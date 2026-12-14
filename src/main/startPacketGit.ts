import { execFile } from 'node:child_process';
import { START_PACKET_COMMITS, type StartPacketGit } from '../shared/startPacket';

const GIT_TIMEOUT_MS = 10_000;
/** Card 3595: a Camp worktree is based on lime/local, so it is tried first. Full refs: a short name is ambiguous beside a remote. */
const BASE_REFS = ['refs/heads/lime/local', 'refs/heads/main', 'refs/heads/master'];

function run(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** Card 2492: the branch state a worker would otherwise gather with git status, log and rev-list. Null off a repo or a branch. */
export async function gatherBranchState(cwd: string): Promise<StartPacketGit | null> {
  const branch = (await run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
  if (!branch) return null;
  let baseRef = '';
  for (const ref of BASE_REFS) {
    if (await run(cwd, ['rev-parse', '--verify', '--quiet', ref]) !== null) { baseRef = ref; break; }
  }
  const base = baseRef.replace(/^refs\/heads\//, '');
  let ahead = 0;
  let behind = 0;
  if (baseRef) {
    const counts = (await run(cwd, ['rev-list', '--left-right', '--count', `${baseRef}...HEAD`]))?.trim().split(/\s+/) ?? [];
    behind = parseInt(counts[0] ?? '', 10) || 0;
    ahead = parseInt(counts[1] ?? '', 10) || 0;
  }
  const dirty = (await run(cwd, ['status', '--porcelain']))?.split('\n').filter(Boolean).map((l) => l.slice(3)) ?? [];
  const commits = (await run(cwd, ['log', `-${START_PACKET_COMMITS}`, '--format=%h %s']))?.split('\n').filter(Boolean) ?? [];
  const head = (await run(cwd, ['rev-parse', 'HEAD']))?.trim() || undefined;
  const diffStat = baseRef && ahead ? ((await run(cwd, ['diff', '--stat', `${baseRef}...HEAD`]))?.trim() || undefined) : undefined;
  return { branch, base: base || 'none', ahead, behind, dirty, commits, head, diffStat };
}
