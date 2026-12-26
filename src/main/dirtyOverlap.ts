// Card 734: which of a merge's own files have uncommitted edits in the main tree. The merge gate (harnessFfMerge) and
// the waiting merge's retry (mergeWait) ask the same question here, so a wait ends exactly when the gate would pass.
import type { defaultGit } from './harnessFfMergeRepo';

type Git = typeof defaultGit;
export type GitAnswer = ReturnType<Git>;

/** Parses dirty paths from `git status --porcelain`. */
export function parseDirtyPaths(porcelainOutput: string): Set<string> {
  const paths = new Set<string>();
  const lines = porcelainOutput.split('\n').filter(Boolean);
  for (const line of lines) {
    if (line.length < 3) continue;
    let p = line.slice(3).trim();
    if (p.includes(' -> ')) {
      const parts = p.split(' -> ');
      for (const part of parts) {
        let clean = part.trim();
        if (clean.startsWith('"') && clean.endsWith('"')) {
          clean = clean.slice(1, -1);
        }
        if (clean) paths.add(clean);
      }
      continue;
    }
    if (p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1);
    }
    if (p) paths.add(p);
  }
  return paths;
}

export const treeStatus = (repo: string, git: Git): GitAnswer => git(repo, ['status', '--porcelain']);

/** The files `base..tip` changes that `status` lists as dirty (a dirty folder covers its files), or null when git
 *  cannot say: the status failed or the commits cannot be listed. */
export function dirtyOverlap(repo: string, base: string, tip: string, git: Git, status: GitAnswer): string[] | null {
  if (status.status !== 0) return null;
  const dirty = parseDirtyPaths(status.stdout);
  if (dirty.size === 0) return [];
  const range = git(repo, ['log', `${base}..${tip}`, '--name-only', '--format=']);
  if (range.status !== 0) return null;
  const touched = new Set(range.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
  const folders = [...dirty].filter((d) => d.endsWith('/'));
  return [...touched].filter((f) => dirty.has(f) || folders.some((d) => f.startsWith(d)));
}
