export type MergeReviewArchiveOptions = {
  repo: string;
  base: string;
  head: string;
  changedFiles: string[];
  dest: string;
  runGit: (args: string[], options: { cwd: string; encoding: 'buffer'; maxBuffer: number }) => Buffer;
  runArchive: (args: string[], options: { cwd: string; dest: string; env: { GIT_LITERAL_PATHSPECS: string } }) => void;
};

export const MERGE_REVIEW_ARCHIVE_ARG_BYTES = 32 * 1024;

export function archiveMergeReviewFiles({ repo, base, head, changedFiles, dest, runGit, runArchive }: MergeReviewArchiveOptions) {
  const changed = new Set(changedFiles);
  const output = runGit(
    ['diff', '--name-only', '-z', '--diff-filter=d', base, head, '--'],
    { cwd: repo, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }
  );
  const atHead = output.toString('utf8').split('\0').filter((file) => file && changed.has(file));
  if (!atHead.length) return { archivedFiles: [] };

  let batch: string[] = [];
  let batchBytes = 0;
  const archiveBatch = () => {
    if (!batch.length) return;
    runArchive(
      ['archive', '--format=tar', head, '--', ...batch],
      { cwd: repo, dest, env: { GIT_LITERAL_PATHSPECS: '1' } }
    );
    batch = [];
    batchBytes = 0;
  };
  for (const file of atHead) {
    const pathspecBytes = Buffer.byteLength(file) + 1;
    if (batch.length && batchBytes + pathspecBytes > MERGE_REVIEW_ARCHIVE_ARG_BYTES) archiveBatch();
    batch.push(file);
    batchBytes += pathspecBytes;
  }
  archiveBatch();
  return { archivedFiles: atHead };
}
