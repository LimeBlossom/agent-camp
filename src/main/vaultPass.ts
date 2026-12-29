/**
 * The keeper stage of a card. patchTask stamps a pending vault pass on a card that merged work when it closes; the
 * harness starts the vault keeper fresh on one such card at a time (the card is its start prompt), the keeper's
 * verdict lands on the card, and its session ends there.
 * Runs under plain node: no electron.
 */

import { KEEPER_VERDICT } from './vaultKeeper';
import { type VaultPass, vaultPassOf } from '../shared/vaultPass';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';

export const VAULT_PASS_ACT = 'vault-pass';
/** A keeper session that ended without a verdict is started again on the same card no sooner than this, so a crashing start cannot loop. */
export const VAULT_PASS_START_GAP_MS = 3 * 60_000;
/** Starts on one card before the harness leaves it pending and moves on to the next. */
export const VAULT_PASS_MAX_STARTS = 5;
/** After a verdict the keeper gets this long to see its tool result before its session is parked. */
export const VAULT_PASS_PARK_GRACE_MS = 5_000;
/** How often the harness looks for a card to start the keeper on: this covers a restart, the end of closing time and a session that died. */
export const VAULT_PASS_PUMP_MS = 60_000;

const TITLE_MAX = 200;
const VERDICT_MAX = 500;
const DATE_LEN = 'yyyy-mm-dd'.length;
const VERDICT = new RegExp('^(?:' + KEEPER_VERDICT + ')$');
const VERDICT_FORMS = '"written <note> <commit sha>", "known <where the vault already has it>" or "cut <why nothing here belongs in the vault>"';

type Raw = Record<string, unknown>;
export interface MergeLink { sha: string; repo: string; target: string }

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

function linksOf(card: unknown): MergeLink[] {
  const list = isRaw(card) && Array.isArray(card.merges) ? card.merges : [];
  return list.filter(isRaw)
    .map((m) => ({ sha: str(m.sha).toLowerCase(), repo: str(m.repo), target: str(m.target) }))
    .filter((m) => m.sha && m.repo);
}

/** The merge links the card holds now and did not hold before. */
export function newMergeLinks(before: unknown, after: unknown): MergeLink[] {
  const had = linksOf(before);
  return linksOf(after).filter((m) => !had.some((x) => x.sha === m.sha && x.repo === m.repo));
}

const isDone = (card: unknown): boolean => isRaw(card) && card.status === 'done';

/** True when this patch closed a card that holds merges, or added a merge to a closed one: Camp does both orders. */
export function closedWithMerges(before: unknown, after: unknown): boolean {
  return isDone(after) && linksOf(after).length > 0 && (!isDone(before) || newMergeLinks(before, after).length > 0);
}

/** The pass to stamp on the card this patch produced. Null when the patch queues nothing: no close, or the card's newest merge already has a pass. */
export function pendingPassFor(before: unknown, after: unknown, now: string): VaultPass | null {
  if (!closedWithMerges(before, after)) return null;
  const links = linksOf(after);
  const sha = links[links.length - 1].sha;
  const had = vaultPassOf(after);
  if (had?.sha === sha) return null;
  return { state: 'pending', sha, at: had?.state === 'pending' ? had.at : now };
}

/** The oldest card still waiting for its verdict, or null. A card started the maximum number of times is passed over. */
export function oldestPendingPass(tasks: readonly unknown[]): { card: Raw; pass: VaultPass } | null {
  let head: { card: Raw; pass: VaultPass } | null = null;
  for (const card of tasks) {
    const pass = vaultPassOf(card);
    if (!isRaw(card) || pass?.state !== 'pending' || (pass.attempts ?? 0) >= VAULT_PASS_MAX_STARTS) continue;
    if (!head || pass.at < head.pass.at) head = { card, pass };
  }
  return head;
}

const WAKE_PREFIX = 'vault pass for card ';

/** The wake reason the pump queues, which names the card the keeper starts on. */
export function vaultPassWakeReason(id: string): string {
  return WAKE_PREFIX + id;
}

/** The card a keeper wake was queued for: only a pump wake names one, and only while that card still waits for its verdict. */
export function vaultPassForWake(tasks: readonly unknown[], reason: string | undefined): { card: Raw; pass: VaultPass } | null {
  if (!reason?.startsWith(WAKE_PREFIX)) return null;
  const id = reason.slice(WAKE_PREFIX.length);
  for (const card of tasks) {
    const pass = vaultPassOf(card);
    if (isRaw(card) && card.id === id && pass?.state === 'pending') return { card, pass };
  }
  return null;
}

/** The card to start the keeper on now: the oldest pending one, unless a start on it is too recent to be called dead. */
export function nextVaultPass(tasks: readonly unknown[], o: { now: number }): { card: Raw; pass: VaultPass } | null {
  const head = oldestPendingPass(tasks);
  if (!head) return null;
  const started = Date.parse(head.pass.sentAt ?? '');
  return Number.isNaN(started) || o.now - started >= VAULT_PASS_START_GAP_MS ? head : null;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max).trimEnd() + '...' : flat;
}

const rows = (list: unknown): Raw[] => (Array.isArray(list) ? list.filter(isRaw) : []);
const texts = (list: unknown): string[] => rows(list).map((e) => str(e.text));
const dated = (v: unknown): string => (str(v) ? ' (' + str(v).slice(0, DATE_LEN) + ')' : '');

/** The card fields people wrote, whole and in reading order: its rulings, lessons and research live in these. */
function cardSections(card: Raw): string[] {
  const answers = rows(card.humanQA).filter((e) => str(e.a))
    .map((e) => 'Asked' + dated(e.askedAt) + ': ' + str(e.q) + '\n\nLime answered' + dated(e.answeredAt) + ': ' + str(e.a));
  const sections: Array<[string, string[]]> = [
    ['Description', [str(card.description)]],
    ["Lime's answers", answers],
    ['Worker notes', [str(card.notes)]],
    ['Boss notes', texts(card.bossNotes)],
    ['Results', [str(card.result), ...texts(card.results)]],
    ['Handoff brief', [str(card.brief)]]
  ];
  return sections.map(([head, parts]): [string, string[]] => [head, parts.filter(Boolean)])
    .filter(([, parts]) => parts.length)
    .map(([head, parts]) => '## ' + head + '\n\n' + parts.join('\n\n'));
}

const where = (link: MergeLink): string => (link.target ? ' into ' + link.target : '') + ' in ' + link.repo;

/** What the keeper's start prompt carries for a closed card: what merged, the whole card, and how to record the verdict. */
export function vaultPassBrief(card: Raw, engine: CampToolEngine): string {
  const id = str(card.id);
  const title = oneLine(str(card.title), TITLE_MAX);
  const lead = 'Card ' + id + ' "' + title + '" (project ' + (str(card.project) || 'unknown') + ') closed after merging '
    + linksOf(card).map((l) => 'commit ' + l.sha + where(l)).join('; ') + '.'
    + ' It is yours for its vault pass: nobody has checked it against the vault, and the commits are the record of what changed.'
    + ' Read the card below for rulings Lime gave, lessons the worker hit and research worth keeping, and write what the vault lacks.';
  const close = 'When the vault is right, call your camp tool ' + campToolCall('vault_pass', engine) + ' with id "' + id + '" and a one-line verdict: ' + VERDICT_FORMS + '.'
    + ' Your session ends when the verdict is recorded; the next card starts a fresh one.';
  return [lead, close, ...cardSections(card)].join('\n\n') + '\n';
}

/** Checks a vault-pass message body: a card id and a one-line verdict in the keeper's three forms. */
export function vaultPassRequest(body: unknown): { ok: true; id: string; verdict: string } | { ok: false; error: string } {
  const b = isRaw(body) ? body : {};
  const id = str(b.id);
  const verdict = str(b.verdict);
  if (!id || !verdict) return { ok: false, error: 'a vault pass needs id and verdict' };
  if (verdict.length > VERDICT_MAX || !VERDICT.test(verdict)) {
    return { ok: false, error: 'the verdict must be one line of at most ' + VERDICT_MAX + ' characters: ' + VERDICT_FORMS };
  }
  return { ok: true, id, verdict };
}
