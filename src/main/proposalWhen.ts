import * as fs from 'node:fs';
import * as path from 'node:path';
import { harmFieldsOf } from '../shared/campCardBar';
import { originFromSource, type CardOrigin } from '../shared/cardOrigin';

export const CARD_PROPOSALS_DIR = 'card-proposals';
/** The only timing a proposer may give: only Lime puts a card in the Backlog, so propose_card has no backlog. */
export const PROPOSAL_WHEN = ['now'] as const;
/** What a stored proposal asked for; "backlog" survives only in proposal files written before it was dropped. */
export type ProposalWhen = 'now' | 'backlog';

/** A proposal file by its name from card-proposals (or .done once drained); undefined when absent or not a bare name. */
function readProposal(hiveRoot: string, fileName: string): Record<string, unknown> | undefined {
  if (!fileName || fileName !== path.basename(fileName)) return undefined;
  for (const dir of [path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done'), path.join(hiveRoot, CARD_PROPOSALS_DIR)]) {
    try {
      const p: unknown = JSON.parse(fs.readFileSync(path.join(dir, fileName), 'utf8'));
      if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch { /* not in this folder */ }
  }
  return undefined;
}

/** What a proposal asked for, read by its file name from card-proposals (or .done once drained); an old "backlog" file still reads as backlog so create_card refuses it. */
export function readProposalWhen(hiveRoot: string, fileName: string): ProposalWhen | undefined {
  const p = readProposal(hiveRoot, fileName);
  if (!p) return undefined;
  return p.when === 'backlog' ? 'backlog' : 'now';
}

/** Card 2227: the origin a card made from this proposal carries, derived from the proposer's session dir. */
export function readProposalOrigin(hiveRoot: string, fileName: string): CardOrigin | undefined {
  const p = readProposal(hiveRoot, fileName);
  const origin = p ? originFromSource(typeof p.source === 'string' ? p.source : undefined) : undefined;
  return origin ? { ...origin, proposal: fileName } : undefined;
}

/** The fields a card made from this proposal gains (its origin and stated harm), and the proposal's timing so a caller can refuse an
 *  old backlog one. Every create path (create_card, an outbox task-create, a title match) takes them from here. */
export function proposalCreateFields(hiveRoot: string, fileName: string): { ok: true; when: ProposalWhen; fields: Record<string, unknown> } | { ok: false; error: string } {
  const when = readProposalWhen(hiveRoot, fileName);
  if (!when) return { ok: false, error: `no card proposal ${fileName}` };
  const origin = readProposalOrigin(hiveRoot, fileName);
  return { ok: true, when, fields: { ...(origin ? { origin } : {}), ...harmFieldsOf(readProposal(hiveRoot, fileName) ?? {}) } };
}

/** A drained proposal still matches a create_card with its title for this long (by proposedAt). */
export const RECENT_DRAINED_MS = 24 * 60 * 60 * 1000;

/** The prefix a daily-review proposal's title carries ("Daily review 2026-12-06: "); a card title drops it. */
const DAILY_REVIEW_TITLE_PREFIX = /^daily review \d{4}-\d{2}-\d{2}:\s*/i;

/** Case- and spacing-insensitive key for matching a create_card title to a proposal title, without a daily-review prefix. */
export function proposalTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').replace(DAILY_REVIEW_TITLE_PREFIX, '').toLowerCase();
}

export interface OpenProposal { file: string; title: string; when: ProposalWhen }

/** Proposal files a ledger card already came from (origin.proposal): they no longer match a title. */
function usedProposalFiles(hiveRoot: string): Set<string> {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: unknown };
    const tasks = Array.isArray(ledger.tasks) ? ledger.tasks : [];
    return new Set(tasks.map((t) => (t as { origin?: { proposal?: unknown } } | null)?.origin?.proposal).filter((p): p is string => typeof p === 'string'));
  } catch { return new Set(); }
}

/**
 * Proposals a create_card with their title is matched to (card 2227: Camp links the card itself, so its origin
 * never depends on fromProposal; an old backlog one is refused instead): still waiting in card-proposals, or
 * drained within RECENT_DRAINED_MS, and not yet the origin of a ledger card. Older drained ones no longer match.
 */
export function openProposals(hiveRoot: string, now: Date): OpenProposal[] {
  if (!hiveRoot) return [];
  const used = usedProposalFiles(hiveRoot);
  const out: OpenProposal[] = [];
  const pending = path.join(hiveRoot, CARD_PROPOSALS_DIR);
  const done = path.join(pending, '.done');
  for (const [dir, drained] of [[pending, false], [done, true]] as const) {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json') || used.has(name)) continue;
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { title?: unknown; when?: unknown; proposedAt?: unknown };
        if (typeof p.title !== 'string') continue;
        if (drained) {
          const at = typeof p.proposedAt === 'string' ? Date.parse(p.proposedAt) : NaN;
          if (!(now.getTime() - at <= RECENT_DRAINED_MS)) continue;
        }
        out.push({ file: name, title: p.title, when: p.when === 'backlog' ? 'backlog' : 'now' });
      } catch { /* unreadable: not a proposal this check can use */ }
    }
  }
  return out;
}

/** Card 2227: what create_card adds for a proposal, by fromProposal or else by an open proposal with the same title.
 *  An old backlog proposal is refused with backlogRefusal (only Lime shelves); no match adds nothing. */
export function createCardProposalFields(hiveRoot: string, fromProposal: string | undefined, title: string, backlogRefusal: string): { ok: true; fields: Record<string, unknown> } | { ok: false; error: string } {
  if (fromProposal) {
    if (!hiveRoot) return { ok: false, error: 'fromProposal needs the hive root, and none is set (HIVE_ROOT unset)' };
    const made = proposalCreateFields(hiveRoot, fromProposal);
    if (!made.ok) return made;
    return made.when === 'backlog' ? { ok: false, error: backlogRefusal } : { ok: true, fields: made.fields };
  }
  const key = proposalTitleKey(title);
  const open = openProposals(hiveRoot, new Date()).find((p) => proposalTitleKey(p.title) === key);
  if (open?.when === 'backlog') return { ok: false, error: `a backlog proposal with this title is waiting: ${open.file}. ${backlogRefusal}` };
  const made = open ? proposalCreateFields(hiveRoot, open.file) : undefined;
  return { ok: true, fields: made?.ok ? made.fields : {} };
}
