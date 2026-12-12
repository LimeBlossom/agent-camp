/** Who wrote a merged change: the card's assignee, difficulty and the models its sessions ran on. Record only. */
export interface ReviewAuthor { cardId: string; assignee?: string; difficulty?: string; model?: string; models?: string[] }
export interface ReviewAuthorQuery { head: string; cardId?: string; branch?: string }

interface CardLike { id?: unknown; assignee?: unknown; difficulty?: unknown; merges?: unknown; models?: unknown }

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The card for a merge, found by id, then by merged sha, then by the branch name (or its last path segment). */
export function reviewAuthorOf(cards: unknown, q: ReviewAuthorQuery): ReviewAuthor | undefined {
  if (!Array.isArray(cards)) return undefined;
  const list = cards as CardLike[];
  const branchTail = q.branch ? q.branch.split('/').pop() : undefined;
  const hasSha = (c: CardLike): boolean => Array.isArray(c.merges) && c.merges.some((m) => (m as { sha?: unknown } | null)?.sha === q.head);
  const card =
    (q.cardId ? list.find((c) => c?.id === q.cardId) : undefined) ??
    list.find((c) => c && hasSha(c)) ??
    (q.branch ? list.find((c) => c && typeof c.id === 'string' && (c.id === q.branch || c.id === branchTail)) : undefined);
  const cardId = str(card?.id);
  if (!card || !cardId) return undefined;
  const out: ReviewAuthor = { cardId };
  const assignee = str(card.assignee);
  const difficulty = str(card.difficulty);
  if (assignee) out.assignee = assignee;
  if (difficulty) out.difficulty = difficulty;
  const runs = (Array.isArray(card.models) ? card.models : []).map((m) => str((m as { model?: unknown } | null)?.model)).filter((m): m is string => !!m);
  if (runs.length) {
    out.model = runs[runs.length - 1];
    out.models = [...new Set(runs)];
  }
  return out;
}
