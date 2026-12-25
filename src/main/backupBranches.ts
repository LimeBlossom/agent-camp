/** The branches Camp makes to back commits up. The names and the globs that match them live together, so a new
 *  shape cannot be added to one without the other in view. The merge gate makes no branch (its trees are detached). */
/** Hex digits of the commit in a backup branch's name. */
const SHA_LEN = 7;
const short = (sha: string): string => sha.slice(0, SHA_LEN);
/** A card's commits found on another holder's detached HEAD. */
export const cardRescueBranch = (cardId: string, holder: string, sha: string): string => `rescue/${cardId}/${holder}-${short(sha)}`;
/** The commits of a detached HEAD in an agent's own card folder. */
export const agentRescueBranch = (agent: string, sha: string): string => `${agent}/rescue-${short(sha)}`;

/** `git log ... --not` arguments for every local branch but the backups and `keep` (short names). A backup holds copies,
 *  so it never bounds what a card's own commits are. --exclude applies to the next --branches only. */
export const branchesButBackups = (keep: Iterable<string> = []): string[] =>
  [...['rescue/*', '*/rescue-' + '[0-9a-f]'.repeat(SHA_LEN), ...keep].map((b) => '--exclude=' + b), '--branches'];
