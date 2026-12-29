import { isBacklogged } from './backlog';

/** Capabilities a card's work needs (Lime, 2026-11-21: the work sets an agent's workspace,
 *  not a per-agent flag). Any of an agent's cards that is not done grants its needs. */
export const CARD_NEEDS = ['unity', 'network', 'chrome', 'libvirt'] as const;

/** Card 4406: libvirt (the host VM socket) is granted only while the card is open: not done, declined, failed, escalated or closed, and not backlogged. */
export const LIBVIRT_OPEN = ['todo', 'doing', 'review', 'blocked'] as const;
export type CardNeed = typeof CARD_NEEDS[number];
/** The `needs` field's tool text, one copy so create_card and patch_card cannot drift. */
export const CARD_NEEDS_DESCRIPTION = 'Capabilities the work needs: "unity" (Unity batch runs), "network" (Codex sandbox network), "chrome" (Claude in Chrome), "libvirt" (win11 VM through Camp\'s broker). Held while the card is open; null clears';

export function isCardNeed(v: unknown): v is CardNeed {
  return typeof v === 'string' && (CARD_NEEDS as readonly string[]).includes(v);
}

export function isCardNeeds(v: unknown): v is CardNeed[] {
  return Array.isArray(v) && v.every(isCardNeed);
}

/** A worker's configured needs: the known capabilities, and each entry that is not one (named, so the caller can log it). */
export function workerNeeds(raw: unknown): { needs: CardNeed[]; bad: string[] } {
  if (raw === undefined || raw === null) return { needs: [], bad: [] };
  if (!Array.isArray(raw)) return { needs: [], bad: [String(raw)] };
  const needs: CardNeed[] = [];
  const bad: string[] = [];
  for (const v of raw) {
    if (isCardNeed(v)) { if (!needs.includes(v)) needs.push(v); } else bad.push(String(v));
  }
  return { needs, bad };
}

export interface CardNeedsOf {
  needs: CardNeed[];
  /** Card ids granting each capability. */
  cards: Record<CardNeed, string[]>;
}

export function cardNeedsOf(tasks: readonly unknown[], agentId: string): CardNeedsOf {
  const cards = Object.fromEntries(CARD_NEEDS.map((n) => [n, [] as string[]])) as Record<CardNeed, string[]>;
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const c = t as { id?: unknown; assignee?: unknown; status?: unknown; needs?: unknown; backloggedAt?: unknown };
    if (c.assignee !== agentId || c.status === 'done' || !Array.isArray(c.needs)) continue;
    const libvirtOpen = (LIBVIRT_OPEN as readonly unknown[]).includes(c.status) && !isBacklogged(c);
    for (const n of c.needs) {
      if (!isCardNeed(n) || cards[n].includes(String(c.id))) continue;
      if (n === 'libvirt' && !libvirtOpen) continue;
      cards[n].push(String(c.id));
    }
  }
  return { needs: CARD_NEEDS.filter((n) => cards[n].length > 0), cards };
}

/** Where Claude in Chrome reaches the extension: the jail proxy allows it while a worker's needs:["chrome"] card is doing. */
export const CHROME_NET_HOSTS = ['bridge.claudeusercontent.com'];

/** The Claude launch for Chrome: Code Mode off (Claude in Chrome is unavailable inside it) and `--chrome`. The Boss always
 *  gets it; a worker only while it holds an open card tagged needs:["chrome"]. Others get nothing and keep Code Mode. */
export function chromeLaunch(isBoss: boolean, cardNeedsChrome: boolean): { flag: boolean; env: Record<string, string> } {
  return isBoss || cardNeedsChrome ? { flag: true, env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' } } : { flag: false, env: {} };
}
