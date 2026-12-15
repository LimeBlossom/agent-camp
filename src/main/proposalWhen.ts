import * as fs from 'node:fs';
import * as path from 'node:path';

export const CARD_PROPOSALS_DIR = 'card-proposals';
/** The only timing a proposer may give: only Lime puts a card in the Backlog, so propose_card has no backlog. */
export const PROPOSAL_WHEN = ['now'] as const;
/** What a stored proposal asked for; "backlog" survives only in proposal files written before it was dropped. */
export type ProposalWhen = 'now' | 'backlog';

/** What a proposal asked for, read by its file name from card-proposals (or .done once drained); an old "backlog" file still reads as backlog so create_card refuses it. */
export function readProposalWhen(hiveRoot: string, fileName: string): ProposalWhen | undefined {
  if (!fileName || fileName !== path.basename(fileName)) return undefined;
  for (const dir of [path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done'), path.join(hiveRoot, CARD_PROPOSALS_DIR)]) {
    try {
      const w = (JSON.parse(fs.readFileSync(path.join(dir, fileName), 'utf8')) as { when?: unknown }).when;
      return w === 'backlog' ? 'backlog' : 'now';
    } catch { /* not in this folder */ }
  }
  return undefined;
}

/** A drained (pre-removal) backlog proposal still blocks a create_card with its title for this long (by proposedAt). */
export const RECENT_DRAINED_MS = 24 * 60 * 60 * 1000;

/** Case- and spacing-insensitive key for matching a create_card title to a proposal title. */
export function proposalTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface OpenBacklogProposal { file: string; title: string }

/**
 * Old backlog proposals that a create_card with their title is refused for (only Lime shelves): still waiting in
 * card-proposals, or drained within RECENT_DRAINED_MS. Older drained ones no longer block.
 */
export function openBacklogProposals(hiveRoot: string, now: Date): OpenBacklogProposal[] {
  if (!hiveRoot) return [];
  const out: OpenBacklogProposal[] = [];
  const pending = path.join(hiveRoot, CARD_PROPOSALS_DIR);
  const done = path.join(pending, '.done');
  for (const [dir, drained] of [[pending, false], [done, true]] as const) {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { title?: unknown; when?: unknown; proposedAt?: unknown };
        if (p.when !== 'backlog' || typeof p.title !== 'string') continue;
        if (drained) {
          const at = typeof p.proposedAt === 'string' ? Date.parse(p.proposedAt) : NaN;
          if (!(now.getTime() - at <= RECENT_DRAINED_MS)) continue;
        }
        out.push({ file: name, title: p.title });
      } catch { /* unreadable: not a proposal this check can use */ }
    }
  }
  return out;
}
