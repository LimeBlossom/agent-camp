/**
 * Non-destructive edits to the task ledger (`hive/tasks.json`).
 *
 * The ledger is a HAND-WRITTEN file: the god appends whatever fields a card
 * needs — `result` (the verbatim Slack reply posted back to the user), `repo`,
 * `scope`, `origin`, `deliverable`, `commit`, `blockedOn`, `notes` — none of
 * which the renderer's display model knows about. Several UI surfaces write the
 * ledger back after a small edit (answer a question, move a card, dismiss one),
 * and `hive:writeTasks` replaces the file wholesale. So any writer holding a
 * partial model of a card silently DELETED every field it didn't know about,
 * on EVERY card on the board, the moment the user touched one of them.
 *
 * Two rules fix that, and both live here so main and the renderer share them:
 *
 *   - `mergeTaskLedger` — the persistence-side backstop. A card the writer
 *     didn't fully describe keeps the fields it already had on disk.
 *   - `patchTaskInLedger` — the caller-side rule. Edit the RAW ledger entry
 *     rather than re-serializing a display model, so a normalizing parser can't
 *     overwrite a field it coerced (a string `priority` re-emitted as a number).
 *
 * Deletion deliberately still works: a card absent from the incoming list is
 * gone. Merging protects fields, never card membership.
 */

/** One raw ledger entry as it sits on disk — an object of unknown fields. */
type RawTask = Record<string, unknown>;

function isRawTask(value: unknown): value is RawTask {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function idOf(value: unknown): string | null {
  if (!isRawTask(value)) return null;
  return typeof value.id === 'string' && value.id ? value.id : null;
}

/**
 * Fold `incoming` over `existing`, matching cards by `id`.
 *
 * The result is `incoming` — its order, and its membership, so removing a card
 * from the list still deletes it. What survives the fold are the fields on the
 * matching on-disk card that `incoming` does not mention.
 *
 * A field the caller DOES send wins, including an explicit `null` — that's the
 * way to clear one. A shallow merge cannot express "delete this key", and it
 * shouldn't: writers here are partial models, so a missing key means "I don't
 * know about this", never "remove it".
 *
 * Entries without a string `id` (a malformed card the god hand-wrote) pass
 * through untouched — there is no key to merge them on, and dropping them would
 * lose data the same way this function exists to prevent.
 */
export function mergeTaskLedger(existing: unknown, incoming: unknown): unknown[] {
  const incomingList = Array.isArray(incoming) ? incoming : [];
  const existingList = Array.isArray(existing) ? existing : [];
  const byId = new Map<string, RawTask>();
  for (const entry of existingList) {
    const id = idOf(entry);
    if (id && !byId.has(id)) byId.set(id, entry as RawTask);
  }
  return incomingList.map((entry) => {
    const id = idOf(entry);
    if (!id) return entry;
    const prior = byId.get(id);
    if (entry === prior) return prior;
    return prior ? { ...prior, ...(entry as RawTask) } : entry;
  });
}

/**
 * Apply `patch` to one card in a RAW ledger array, leaving every other card —
 * and every other field of the patched card — byte-identical.
 *
 * This is what a UI edit should write. Re-serializing the display model instead
 * feeds the ledger a normalized card: `parseTasks` coerces a hand-written
 * `priority: "high"` to the number `3` and re-emits `dependsOn: []` for a card
 * that spells the key `deps`, and those coercions are real values, so they beat
 * `mergeTaskLedger` and land on disk. Patching the raw entry never produces
 * them in the first place.
 */
export function patchTaskInLedger(
  rawTasks: unknown,
  id: string,
  patch: Record<string, unknown>
): unknown[] {
  const list = Array.isArray(rawTasks) ? rawTasks : [];
  return list.map((entry) => (idOf(entry) === id ? { ...(entry as RawTask), ...patch } : entry));
}

export function isOpenAsk(entry: unknown): entry is RawTask {
  return isRawTask(entry) && typeof entry.q === 'string' && !entry.a && !entry.dismissedAt;
}

/** True when a card carries an open ask for Lime in humanQA. */
export function hasOpenAsk(card: { humanQA?: unknown }): boolean {
  return Array.isArray(card.humanQA) && card.humanQA.some(isOpenAsk);
}

/** The answered entry a stale open copy of the same question is settled by: same q, answered at or after the copy was asked. */
function settledTwin(qa: unknown[], copy: RawTask): RawTask | undefined {
  const asked = Date.parse(copy.askedAt as string);
  let best: RawTask | undefined;
  for (const f of qa) {
    if (!isRawTask(f) || f === copy || f.q !== copy.q || !f.a || typeof f.answeredAt !== 'string') continue;
    if (Date.parse(f.answeredAt) >= asked && (!best || Date.parse(f.answeredAt) > Date.parse(best.answeredAt as string))) best = f;
  }
  return best;
}

/**
 * Answer `target` with `fields` (identity match). With `copies`, every other OPEN entry with the same
 * question text takes the same answer: an identical copy is the same question, so Lime's answer covers it.
 */
export function answerOpenAsks<T extends { q?: unknown }>(qa: T[], target: T, fields: Record<string, unknown>, copies: boolean): T[] {
  return qa.map((e) => {
    if (e === target) return { ...e, ...fields };
    return copies && isOpenAsk(e) && e.q === target.q ? { ...e, ...fields } : e;
  });
}

/**
 * A card holds at most ONE open ask (no answer, not dismissed): the last one in its
 * humanQA list. Every earlier open ask is dismissed, never answered, with
 * `supersededBy` set to the newest ask's askedAt, so it stays in the card's history.
 * An open copy of a question that an identical, later-answered copy already answered is
 * settled with that answer (the ASK ME copies bug, card task-20261206203718-2126).
 * Returns the same card object when nothing changes, plus how many asks it retired or settled.
 */
export function retireSupersededAsks<T>(card: T, now: string): { card: T; retired: number } {
  if (!isRawTask(card) || !Array.isArray(card.humanQA)) return { card, retired: 0 };
  let settled = 0;
  const qa = (card.humanQA as unknown[]).map((e) => {
    if (!isOpenAsk(e) || typeof e.askedAt !== 'string') return e;
    const twin = settledTwin(card.humanQA as unknown[], e);
    if (!twin) return e;
    settled++;
    return { ...e, a: twin.a, answeredAt: twin.answeredAt };
  });
  let newest = -1;
  for (let i = qa.length - 1; i >= 0; i--) if (isOpenAsk(qa[i])) { newest = i; break; }
  if (newest < 0) return settled ? { card: { ...card, humanQA: qa } as T, retired: settled } : { card, retired: 0 };
  const by = (qa[newest] as RawTask).askedAt;
  const supersededBy = typeof by === 'string' && by ? by : now;
  let retired = 0;
  const next = qa.map((e, i) => {
    if (i >= newest || !isOpenAsk(e)) return e;
    retired++;
    return { ...e, dismissedAt: now, supersededBy };
  });
  const total = retired + settled;
  return total ? { card: { ...card, humanQA: next } as T, retired: total } : { card, retired: 0 };
}
