// The private copy of ~/.claude a card's worker edits. The live repo's git dir is read-only in the jail, so nothing in the
// copy reaches it: finish_card names the files, the harness builds the commit (hiveClaudeChange.ts).
// Git runs here only in a clone this function has just made, never in one a worker has written to: its config could run code.
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { CardContextError, branchCarries, gitRun } from './cardClone';
import { carriedChange, declinedChanges } from './claudeCardState';
import { refName } from './claudeProposal';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import { hiveScratchRoot } from './workspacePaths';

/** Where an agent's copy for a card is. */
export const claudeCopyDir = (agentId: string, cardId: string): string => join(hiveScratchRoot(), agentId, `claude-${cardId}`);

/** A card started before the copies: its branch in the live repo with work main lacks, and the folder it is checked out in. */
async function branchBeforeCopies(configDir: string, card: HiveTask): Promise<{ branch: string; at?: string } | undefined> {
  const refs = await gitRun(configDir, ['for-each-ref', '--sort=-committerdate', '--no-merged=refs/heads/main', '--format=%(refname:strip=2)', 'refs/heads']);
  if (refs.out === null) return undefined;
  const mine = refs.out.split('\n').filter((b) => branchCarries(b, card.id));
  const branch = mine.find((b) => b === card.branch || b === card.testsReady?.branch) ?? mine[0];
  if (!branch) return undefined;
  const list = (await gitRun(configDir, ['worktree', 'list', '--porcelain'])).out ?? '';
  const at = list.split('\n\n').find((w) => w.split('\n').includes(`branch refs/heads/${branch}`))?.split('\n')[0].slice('worktree '.length);
  return { branch, ...(at ? { at } : {}) };
}

/** The first free name for an older copy, which is kept: it may hold edits nobody sent. */
function setAside(dir: string): string {
  for (let n = 1; ; n++) {
    const to = `${dir}-old-${n}`;
    if (existsSync(to)) continue;
    renameSync(dir, to);
    return to;
  }
}

/** The folder `agentId` works in for the card. The agent that holds the newest copy keeps it with its edits. Anyone else
 *  gets a new one: at the change the card carries, else at live main. */
export async function prepareClaudeCopy(hive: HiveManager, agentId: string, cardId: string, configDir: string): Promise<{ cwd: string; note?: string }> {
  const card = hive.cardRecord(cardId) as unknown as HiveTask;
  const dir = claudeCopyDir(agentId, cardId);
  const by = card.claudeCopyBy;
  if (by === agentId && existsSync(join(dir, '.git'))) return { cwd: dir };
  const notes: string[] = [];
  if (existsSync(dir)) notes.push(`Your older copy of this card's files is kept in ${setAside(dir)}.`);
  mkdirSync(join(hiveScratchRoot(), agentId), { recursive: true });
  const git = async (cwd: string, args: string[]): Promise<void> => {
    const r = await gitRun(cwd, args);
    if (r.out === null) throw new CardContextError(`the copy of ~/.claude could not be made: git ${args[0]}: ${r.err}`);
  };
  await git(join(hiveScratchRoot(), agentId), ['clone', '-q', '--no-hardlinks', '-b', 'main', configDir, dir]);
  const change = carriedChange(card);
  if (change) {
    const got = await gitRun(dir, ['fetch', '-q', 'origin', refName(cardId)]);
    // origin/main stays live main, so finish_card still measures the whole change.
    if (got.out !== null && (await gitRun(dir, ['checkout', '-q', '-B', 'main', change.head])).out !== null) notes.push(`It starts at ${change.head.slice(0, 7)}, the change this card already proposed (${change.paths.join(', ')}).`);
    else notes.push(`The change this card proposed (${change.head.slice(0, 7)}) could not be read, so the copy starts at live main.`);
  }
  const old = card.claudeChange ? undefined : await branchBeforeCopies(configDir, card);
  if (old) {
    await git(dir, ['checkout', '-q', '-B', 'main', `refs/remotes/origin/${old.branch}`]);
    notes.push(`It starts at the card's earlier branch ${old.branch}, which no longer merges.${old.at ? ` Uncommitted files, if any, are still in ${old.at}.` : ''}`);
  }
  const no = change ? undefined : declinedChanges(card).at(-1);
  if (no) notes.push(`It starts at live main: ${no.line}${no.head ? `, about ${no.head.slice(0, 7)}` : ''}.`);
  if (by && by !== agentId && existsSync(claudeCopyDir(by, cardId))) notes.push(`${hive.registry().agents[by]?.name ?? by} worked in ${claudeCopyDir(by, cardId)}; edits not sent with a done are only there.`);
  hive.patchTask(cardId, { claudeCopyBy: agentId, ...(old ? { branch: undefined, resolvedBranch: undefined, reviewPassed: undefined, testsReady: undefined } : {}) } as Partial<HiveTask>);
  return { cwd: dir, ...(notes.length ? { note: `YOUR COPY OF ~/.claude: ${notes.join(' ')}` } : {}) };
}
