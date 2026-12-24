/** A card's review and symptom check name the head they judged. The gate then rebases that head onto a moved target. */

type Git = (dir: string, args: string[]) => { status: number | null; stdout: string };

/** Whether `tip` holds exactly what git makes of `judged` on tip's base with no hand edit: merging `judged` onto that base
 *  gives tip's own tree. Patch ids miss this, since they hash the context lines a moved target changes. False on a
 *  conflict, any git failure, or a judged head or tip that changes nothing past the target. */
export function isCleanRebaseOf(repo: string, judged: string, tip: string, target: string, git: Git): boolean {
  const read = (args: string[]): string => {
    const r = git(repo, args);
    return r.status === 0 ? r.stdout.trim().split('\n')[0] : '';
  };
  try {
    const tipSha = read(['rev-parse', '--verify', '-q', `${tip}^{commit}`]);
    const base = tipSha && read(['merge-base', target, tipSha]);
    if (!base || base === tipSha) return false;
    const replayed = read(['merge-tree', '--write-tree', base, judged]);
    const treeOf = (sha: string): string => read(['rev-parse', '--verify', '-q', `${sha}^{tree}`]);
    return !!replayed && replayed !== treeOf(base) && replayed === treeOf(tipSha);
  } catch {
    return false;
  }
}
