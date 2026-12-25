import { isBacklogged } from './backlog';

type Card = Record<string, unknown> & { id: string; status?: unknown; backloggedAt?: unknown };
type Ask = Record<string, unknown> & { q: string };

function isCard(value: unknown): value is Card {
  return !!value && typeof value === 'object' && typeof (value as Card).id === 'string';
}

export function relatedIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id))] : [];
}

function isQuestion(value: unknown): value is Ask {
  return !!value && typeof value === 'object' && typeof (value as Ask).q === 'string';
}

function questions(value: unknown): Ask[] {
  return Array.isArray(value) ? value.filter(isQuestion) : [];
}

function isOpen(ask: Ask): boolean {
  return !ask.a && !ask.dismissedAt;
}

function appendNote(card: Card, note: string): Card {
  const prior = Array.isArray(card.notes) ? card.notes.join('\n') : card.notes;
  return { ...card, notes: prior ? `${prior}\n${note}` : note };
}

export function cardRelationError(
  cards: readonly unknown[], id: string | undefined, related: unknown, supersededBy: unknown
): string | undefined {
  if (related !== undefined && (!Array.isArray(related) || related.some((entry) => typeof entry !== 'string' || !entry))) {
    return 'related must be a list of card ids';
  }
  if (supersededBy !== undefined && (typeof supersededBy !== 'string' || !supersededBy)) {
    return 'supersededBy must be a card id';
  }
  if (related === undefined && supersededBy === undefined) return;
  const byId = new Map(cards.filter(isCard).map((card) => [card.id, card]));
  for (const ref of [...relatedIds(related), ...(typeof supersededBy === 'string' ? [supersededBy] : [])]) {
    if (ref === id) return `card ${ref} cannot link to itself`;
    if (!byId.has(ref)) return `unknown card id ${ref}`;
  }
  const visited = new Set([id]);
  let next: unknown = supersededBy;
  while (typeof next === 'string') {
    if (visited.has(next)) return `supersededBy would create a cycle through ${next}`;
    visited.add(next);
    next = byId.get(next)?.supersededBy;
  }
}

/** Apply one edit to both ends before the ledger is written. */
export function editCardRelations(
  ledger: readonly unknown[], card: Card, previous: Card | undefined, now: string
): unknown[] {
  const ids = new Set(relatedIds(card.related));
  const targetId = typeof card.supersededBy === 'string' ? card.supersededBy : undefined;
  if (targetId) ids.add(targetId);
  const superseding = !!targetId && targetId !== previous?.supersededBy;
  const sourceAsk = superseding ? questions(card.humanQA).reverse().find(isOpen) : undefined;
  let moved = false;
  const next = ledger.map((peer) => {
    if (!isCard(peer) || peer.id === card.id) return peer;
    const reverse = new Set(relatedIds(peer.related));
    const linked = reverse.has(card.id);
    if (peer.supersededBy === card.id) ids.add(peer.id);
    if (ids.has(peer.id)) reverse.add(card.id);
    else reverse.delete(card.id);
    const edit = linked !== reverse.has(card.id) ? { ...peer, related: [...reverse] } : peer;
    if (peer.id !== targetId || !sourceAsk) return edit;
    // An approval names the old branch. Keep that ask in the old history.
    if (sourceAsk.q === ((card.approveAction ?? previous?.approveAction) as { q?: unknown } | undefined)?.q
      || peer.status === 'doing' || peer.status === 'done' || peer.supersededBy
      || peer.heldAnswer || isBacklogged(peer) || questions(peer.humanQA).some(isOpen)) return edit;
    moved = true;
    return {
      ...edit, parkedFrom: undefined, parkedAt: undefined,
      humanQA: [...(Array.isArray(peer.humanQA) ? peer.humanQA : []), sourceAsk], updatedAt: now
    };
  });
  let source: Card = { ...card, related: [...ids] };
  if (superseding) {
    source = {
      ...source, status: 'done', merge: false, approveAction: undefined,
      heldAnswer: undefined, parkedFrom: undefined, parkedAt: undefined
    };
    if (sourceAsk) {
      // Camp's own dismissal carries supersededBy, as a retired ask does: it is not Lime dismissing the ask.
      source.humanQA = (card.humanQA as unknown[]).map((ask) => (
        isQuestion(ask) && isOpen(ask) ? { ...ask, dismissedAt: now, supersededBy: now } : ask
      ));
    }
    const suffix = sourceAsk ? (moved ? `; open ask moved to ${targetId}` : '; open ask dropped') : '';
    source = appendNote(source, `Superseded by ${targetId}${suffix}`);
  }
  return next.map((entry) => isCard(entry) && entry.id === card.id ? source : entry);
}

export interface RelatedNotice {
  source: string;
  changes: string[];
  asks: string[];
}

/** Notes follow real ledger transitions, including status changes from automatic writers. */
export function noteRelatedChanges(
  before: readonly unknown[], after: unknown[]
): { cards: unknown[]; notices: RelatedNotice[] } {
  const notices: RelatedNotice[] = [];
  const edits = new Map<string, Card>();
  const linked = after.filter((card): card is Card => isCard(card) && Array.isArray(card.related) && card.related.length > 0);
  if (!linked.length) return { cards: after, notices };
  const byId = new Map(after.filter(isCard).map((card) => [card.id, card]));
  const previous = new Map(before.filter(isCard).map((card) => [card.id, card]));
  for (const source of linked) {
    const prior = previous.get(source.id);
    if (!prior) continue;
    // todo/blocked/doing flips are wrap-up and restart park/unpark churn, never worth a note or a Boss mail.
    const churn = new Set(['todo', 'blocked', 'doing']);
    const changes: string[] = source.status !== prior.status && typeof source.status === 'string' && !churn.has(source.status) ? [source.status] : [];
    const openBefore = questions(prior.humanQA).filter(isOpen);
    for (const answer of questions(source.humanQA)) {
      if (typeof answer.a === 'string' && answer.a.trim() && openBefore.some((ask) => ask.q === answer.q && ask.askedAt === answer.askedAt)) {
        changes.push(`answered: ${answer.a.replace(/\s+/g, ' ').trim()}`);
      }
    }
    if (!changes.length) continue;
    const asks: string[] = [];
    for (const id of relatedIds(source.related)) {
      const peer = edits.get(id) ?? byId.get(id);
      if (!peer || peer.status === 'done' || id === source.id) continue;
      edits.set(id, appendNote(peer, changes.map((change) => `related ${source.id} -> ${change}`).join('\n')));
      if (questions(peer.humanQA).some(isOpen)) asks.push(id);
    }
    if (asks.length) notices.push({ source: source.id, changes, asks });
  }
  return { cards: edits.size ? after.map((card) => (isCard(card) ? edits.get(card.id) ?? card : card)) : after, notices };
}

export function cardRelationLines(
  card: { related?: unknown; supersededBy?: unknown },
  cards: readonly { id: string; status?: string; title?: string; humanQA?: unknown }[]
): string[] {
  const lines = relatedIds(card.related).map((id) => {
    const peer = cards.find((entry) => entry.id === id);
    if (!peer) return `Related: ${id} (missing)`;
    const open = peer.status !== 'done' && questions(peer.humanQA).some(isOpen);
    return `Related: ${id} (${peer.status ?? 'todo'}, open ask ${open ? 'yes' : 'no'}, ${peer.title || id})`;
  });
  if (typeof card.supersededBy === 'string' && card.supersededBy) lines.unshift(`Superseded by ${card.supersededBy}`);
  return lines;
}
