type Raw = Record<string, unknown>;

export interface DoneMessageText {
  subject?: unknown;
  body?: unknown;
  conversation?: unknown;
  /** The typed card id a done carries (outbox field cardId). Preferred over any text. */
  cardId?: unknown;
  /** True on a harness copy of an accepted done (review-accepted-<card>.json): bound to its typed card, never re-bound (card 3093). */
  replay?: unknown;
}

/** How a done reached its card. 'typed': the done's cardId. 'named': a card id in the subject or the
 *  Implemented line, or a card number in the subject. 'wake': the card the sender's session was started or woken on. 'sole': the sender's only open card. */
export type DoneCardResolution =
  | { card: Raw; via: 'typed' | 'named' | 'wake' | 'sole' }
  | { card: null; reason: string; conflict?: true };

const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

/** The trimmed typed cardId of a done, or undefined when it carries none. */
export function doneTypedCardId(msg: unknown): string | undefined {
  const v = isRaw(msg) ? msg.cardId : undefined;
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** True when `id` appears in `text` as a whole card id, not as part of a longer one. */
export function mentionsCardId(text: string, id: string): boolean {
  let at = text.indexOf(id);
  while (at >= 0) {
    const before = at === 0 ? '' : text[at - 1];
    const after = text[at + id.length] ?? '';
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
    at = text.indexOf(id, at + 1);
  }
  return false;
}

export function doneMessageText(msg: DoneMessageText): string {
  return [msg.subject, msg.body, msg.conversation].map((v) => (typeof v === 'string' ? v : '')).join('\n');
}

function explicitDoneCards(msg: DoneMessageText, tasks: readonly unknown[]): (Raw & { id: string })[] {
  const subject = typeof msg.subject === 'string' ? msg.subject : '';
  const openingLine = typeof msg.body === 'string' ? msg.body.trimStart().split(/\r?\n/, 1)[0] : '';
  const declaration = /^Implemented\s/i.test(openingLine) ? openingLine : '';
  const text = subject + '\n' + declaration;
  return tasks.filter((t): t is Raw & { id: string } =>
    isRaw(t) && typeof t.id === 'string' && t.id.length > 0 && mentionsCardId(text, t.id));
}

/** The held card a done is about: its typed cardId, else the one card its subject or Implemented line names. */
export function resolveHeldDoneCard<T extends { id: string }>(msg: DoneMessageText, tasks: readonly unknown[], held: readonly T[]): T | undefined {
  if (!held.length) return;
  const typed = doneTypedCardId(msg);
  if (typed !== undefined) return held.find((t) => t.id === typed);
  const explicit = explicitDoneCards(msg, tasks);
  if (explicit.length > 0) return explicit.length === 1 ? held.find((t) => t.id === explicit[0].id) : undefined;
  // The worker's only held approval: a fact of its state, retried as before (not a guess from text).
  return held.length === 1 ? held[0] : undefined;
}

/** The numeric tail of a card id (task-20261205084956-1864 -> 1864), when it has one. */
export function cardSuffix(id: string): string | undefined {
  const tail = id.split('-').pop() ?? '';
  return /^\d+$/.test(tail) ? tail : undefined;
}

/** True when `suffix` appears in `text` as a whole number, not as part of a longer one. */
function mentionsSuffix(text: string, suffix: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${suffix}(?![A-Za-z0-9])`).test(text);
}

const isOpen = (t: Raw): boolean => t.status === 'todo' || t.status === 'doing';

/** The words a held-merge mail uses for how a done reached its card. */
const BINDING_TEXT: Record<'typed' | 'named' | 'wake' | 'sole', string> = {
  typed: 'bound by its typed cardId',
  named: 'bound by the card the done names',
  wake: 'bound by the card its session ran on',
  sole: "bound by the sender's only open card"
};

/** "card <id> (bound by ...)": the card a done resolved to and how, for the mail that holds or refuses its merge. */
export function describeDoneBinding(r: DoneCardResolution | { card: { id?: unknown }; via: keyof typeof BINDING_TEXT }): string {
  if (!r.card) return 'no card';
  return `card ${String(r.card.id)} (${BINDING_TEXT[r.via]})`;
}

/** A branch name as the done's prose or a card field writes it, without a refs/heads/ or origin/ prefix. */
function normBranch(b: string): string {
  return b.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '').toLowerCase();
}

/** The branches a done claims as its own ("branch <name>", "Branch: <name>") in its subject or body, trailing
 *  punctuation stripped. A branch named in passing (the target, a base) is a claim too: only a claim that is one of the
 *  sender's cards' branches ever counts against a binding. */
export function doneBranchClaims(msg: DoneMessageText): string[] {
  const text = [msg.subject, msg.body].map((v) => (typeof v === 'string' ? v : '')).join('\n');
  const claims = [...text.matchAll(/\bbranch(?:\s*:\s*|\s+)[`'"(]?([A-Za-z0-9][\w./-]*)/gi)]
    .map((m) => m[1].replace(/[./]+$/, ''))
    .filter((b) => b.length > 0);
  return [...new Set(claims)];
}

/** The worker part of a sender id (charmander-mv1d931e -> charmander), as its own branches are prefixed. */
export function senderWorkerName(sender: string): string {
  return sender.replace(/-[a-z0-9]+$/i, '').toLowerCase();
}

/** True when `branch` is in a worker's own namespace (<name>/...), by its roster name or its id without the -suffix. */
export function branchInWorkerNamespace(branch: string, workerId: string, name?: string): boolean {
  const prefixes = [name, senderWorkerName(workerId)].filter((n): n is string => !!n).map((n) => n.toLowerCase());
  const lower = branch.trim().toLowerCase();
  return prefixes.some((p) => lower.startsWith(`${p}/`));
}

/** Every branch name a card is known by: its typed branch, resolved, approve-action and testsReady branches, and the
 *  worker's own <worker>/<card id> branch. Normalised for comparison with a claim. */
function cardBranchNames(card: Raw, worker: string): string[] {
  const ready = isRaw(card.testsReady) ? card.testsReady : null;
  const approve = isRaw(card.approveAction) ? card.approveAction : null;
  return [card.branch, card.resolvedBranch, approve?.branch, ready?.branch, `${worker}/${String(card.id)}`]
    .filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
    .map(normBranch);
}

/** The sender's card a done message is about. A card the done names outranks the card its session ran on, and the
 *  branch the done claims must agree with the card it binds; any disagreement is refused, never guessed (card 2398):
 *  1. the typed cardId; it must be one of the sender's cards;
 *  2. a full card id in the subject or the Implemented opening line;
 *  3. a card whose number the subject names (1864 for ...-1864) and whose branch the done claims, whatever its status
 *     short of done;
 *  4. the card the sender's headless wake ran on (`wakeCardIds`, lead first; an open one, else a blocked one);
 *  5. the unique number of one of the sender's open cards in the subject;
 *  6. the sender's sole open card: its one doing card, else its one todo card.
 *  A card numbered in the subject that is not the card steps 4-6 pick, with no claimed branch to settle it, is refused.
 *  So is any binding when the done claims a branch of the sender's other open or blocked cards and none of the bound
 *  card's. The body is read only for those branch claims. Every refusal names the fix (a cardId) and the sender's open
 *  cards; `conflict` marks one where the done points to two different cards. */
export function resolveDoneCard(sender: string, msg: DoneMessageText, tasks: readonly unknown[], wakeCardIds: readonly string[]): DoneCardResolution {
  const mine = cardsAssignedTo(tasks, sender);
  const refuse = (why: string, conflict = false): DoneCardResolution => {
    const open = mine.filter(isOpen).map((t) => `${String(t.id)} (${String(t.status)})`);
    return { card: null, reason: `${why}; add "cardId": "<the card id>" to the done message (or put the full card id in its subject) and send it again; ${sender}'s open cards: ${open.length ? open.join(', ') : 'none'}`, ...(conflict ? { conflict: true as const } : {}) };
  };
  // The done's branch claims that are one of the sender's unfinished cards' branches, by card.
  const worker = senderWorkerName(sender);
  const claims = doneBranchClaims(msg);
  const claimed = mine
    .filter((t) => t.status !== 'done')
    .map((card) => {
      const names = cardBranchNames(card, worker);
      return { card, branches: claims.filter((c) => names.includes(normBranch(c))) };
    })
    .filter((x) => x.branches.length > 0);
  const isClaimed = (card: Raw): boolean => claimed.some((x) => x.card === card);
  const bind = (card: Raw, via: keyof typeof BINDING_TEXT): DoneCardResolution => {
    if (!claimed.length || isClaimed(card)) return { card, via };
    const other = claimed[0];
    return refuse(`the done claims branch ${other.branches[0]}, which is card ${String(other.card.id)}'s, but it is ${describeDoneBinding({ card, via })}, whose branch it never names`, true);
  };
  const typed = doneTypedCardId(msg);
  if (typed !== undefined) {
    const card = mine.find((t) => t.id === typed);
    if (!card) return refuse(`cardId ${typed} is not one of ${sender}'s cards`);
    if (isRaw(msg) && msg.replay === true) return { card, via: 'typed' };
    return bind(card, 'typed');
  }
  const explicit = explicitDoneCards(msg, mine);
  if (explicit.length === 1) return bind(explicit[0], 'named');
  if (explicit.length > 1) return refuse(`the done names ${explicit.length} of ${sender}'s cards (${explicit.map((t) => t.id).join(', ')})`);
  const head = typeof msg.subject === 'string' ? msg.subject : '';
  // A done or closed card of the same number is not the card this done is about (card 1914).
  const numbered = mine.filter((t) => {
    const suffix = cardSuffix(t.id as string);
    return t.status !== 'done' && !!suffix && mentionsSuffix(head, suffix);
  });
  const confirmed = numbered.filter(isClaimed);
  if (confirmed.length === 1) return { card: confirmed[0], via: 'named' };
  if (confirmed.length > 1) return refuse(`the done names ${confirmed.length} of ${sender}'s cards (${confirmed.map((t) => t.id).join(', ')})`);
  // An open wake card is the done's card. A blocked one was parked on purpose (a question, a dependency), so it
  // only stands in when no wake card is open: the done's own auto-block has just parked it blocked (card 1914).
  const wakeCards = wakeCardIds.map((id) => mine.find((t) => t.id === id)).filter((t): t is Raw => !!t);
  const wakeOpen = wakeCards.filter(isOpen);
  const wakeLead = wakeOpen.length ? wakeOpen[0] : wakeCards.find((t) => t.status === 'blocked');
  const openNumbered = numbered.filter(isOpen);
  if (!wakeLead && openNumbered.length > 1) return refuse(`the done names ${openNumbered.length} of ${sender}'s cards (${openNumbered.map((t) => t.id).join(', ')})`);
  const doing = mine.filter((t) => t.status === 'doing');
  const sole = doing.length ? doing : mine.filter(isOpen);
  const pick: { card: Raw; via: keyof typeof BINDING_TEXT } | null = wakeLead
    ? { card: wakeLead, via: 'wake' }
    : openNumbered.length === 1
      ? { card: openNumbered[0], via: 'named' }
      : sole.length === 1 ? { card: sole[0], via: 'sole' } : null;
  if (!pick) return refuse(`the done names no card of ${sender}'s`);
  const disagree = numbered.filter((t) => t !== pick.card);
  if (disagree.length) {
    return refuse(`the done's subject names card ${disagree.map((t) => String(t.id)).join(', ')} by its number, but it is ${describeDoneBinding(pick)}, and it claims no branch that settles which`, true);
  }
  return bind(pick.card, pick.via);
}

type LedgerIndex = { length: number; byAssignee: Map<unknown, Raw[]>; byRequeuedFrom: Map<unknown, Raw[]>; byId: Map<string, Raw> };
const ledgerIndexes = new WeakMap<readonly unknown[], LedgerIndex>();
/** One walk of a ledger array, kept while the array lives (card 4830): the router asks each held done's gates about
 *  the sender's cards on every pass, and each ask scanned the whole ledger. Ledger writes replace the array; a length
 *  change rebuilds the index all the same. Cards without a string id are left out, and the first card with an id wins. */
function ledgerIndex(tasks: readonly unknown[]): LedgerIndex {
  const known = ledgerIndexes.get(tasks);
  if (known && known.length === tasks.length) return known;
  const index: LedgerIndex = { length: tasks.length, byAssignee: new Map(), byRequeuedFrom: new Map(), byId: new Map() };
  const add = (map: Map<unknown, Raw[]>, key: unknown, card: Raw): void => {
    const list = map.get(key);
    if (list) list.push(card); else map.set(key, [card]);
  };
  for (const t of tasks) {
    if (!isRaw(t) || typeof t.id !== 'string') continue;
    if (!index.byId.has(t.id)) index.byId.set(t.id, t);
    add(index.byAssignee, t.assignee, t);
    // Card 3523: a hand-off releases the assignee, and the author's later dones (a new head, a replay) still name it.
    const by = isRaw(t.handedOff) ? t.handedOff.by : undefined;
    if (!t.assignee && typeof by === 'string' && by) add(index.byAssignee, by, t);
    // A released card whose Boss wait ended (a triage, a held merge) keeps its author as releasedBy; a fresh done
    // from that author still names it.
    else if (!t.assignee && t.status !== 'done' && typeof t.releasedBy === 'string' && t.releasedBy) add(index.byAssignee, t.releasedBy, t);
    if (t.requeuedFrom !== undefined) add(index.byRequeuedFrom, t.requeuedFrom, t);
  }
  ledgerIndexes.set(tasks, index);
  return index;
}
/** The ledger's cards assigned to `assignee`, in ledger order. */
export function cardsAssignedTo(tasks: readonly unknown[], assignee: string): readonly Raw[] {
  return ledgerIndex(tasks).byAssignee.get(assignee) ?? [];
}
/** The ledger's cards re-queued away from `worker` (requeuedFrom), in ledger order. */
export function cardsRequeuedFrom(tasks: readonly unknown[], worker: string): readonly Raw[] {
  return ledgerIndex(tasks).byRequeuedFrom.get(worker) ?? [];
}
/** The first ledger card with this id. */
export function cardWithId(tasks: readonly unknown[], id: string): Raw | undefined {
  return ledgerIndex(tasks).byId.get(id);
}

/** The ledger is held weakly: a message outlives its pass (a queued suite job keeps it), and a strong entry kept that
 *  pass's whole ledger copy alive with it. */
const resolved = new WeakMap<object, { sender: string; text: string; tasks: WeakRef<readonly unknown[]>; wake: readonly string[]; result: DoneCardResolution }>();
/** resolveDoneCard, answered once per message, ledger array and wake list: the router asks about the same done from
 *  several gates on every pass, and each scan walks the whole ledger. Ledger writes replace the array, never edit it. */
export function resolveDoneCardCached(sender: string, msg: DoneMessageText, tasks: readonly unknown[], wakeCardIds: readonly string[]): DoneCardResolution {
  const text = JSON.stringify(msg);
  const hit = resolved.get(msg);
  if (hit && hit.sender === sender && hit.tasks.deref() === tasks && hit.wake === wakeCardIds && hit.text === text) return hit.result;
  const result = resolveDoneCard(sender, msg, tasks, wakeCardIds);
  resolved.set(msg, { sender, text, tasks: new WeakRef(tasks), wake: wakeCardIds, result });
  return result;
}
