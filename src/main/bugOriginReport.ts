// Card 615: the bug origin report. Confirmed origins only are charged to an agent, model and step kind, weighted by what
// the fix cost (the fix card's spend, the declined merge and the reworks of the card it declined). Record and report
// only: model pick does not read this.
import { type BugOrigin, type OriginCandidate, type OriginGit, buildCommitIndex, cardInfoFrom, defaultOriginGit, mergeLinksOf, resolveOrigin, ORIGIN_INDEX_LINKS } from './bugOrigin';
import { lifetimeUsdBySessionFromLedger, lifetimeUsdFromLedger } from './costLifetime';

interface Bucket { bugs: number; fixUsd: number; declined: number; reworks: number }
export interface AgentBucket extends Bucket { ownUsd: number }
export interface Totals { bugs: number; fixUsd: number }
export interface BugOriginReport {
  byAgent: Record<string, AgentBucket>;
  byModel: Record<string, Bucket>;
  byStepKind: Record<string, Bucket>;
  /** Fix cards with candidates but no confirmed origin yet (or none ever): a guess is never charged to an agent. */
  unconfirmed: Totals;
  /** Fix cards whose origin is pre-existing/unknown. */
  unknown: Totals;
  /** Confirmed origins in no merge link: no card, agent or model to charge. */
  unattributed: Totals;
}
type CardLike = { id: string; bugOrigin?: BugOrigin; sendBackHistory?: unknown[] } & Record<string, unknown>;

const empty = (): Bucket => ({ bugs: 0, fixUsd: 0, declined: 0, reworks: 0 });
const add = (t: Totals, usd: number): void => { t.bugs += 1; t.fixUsd += usd; };

export function buildBugOriginReport(i: { cards: readonly CardLike[]; cardUsd: ReadonlyMap<string, number>; agentUsd: ReadonlyMap<string, number>; resolve?: (origin: BugOrigin, sha: string) => OriginCandidate | null; mapId?: (id: string) => string }): BugOriginReport {
  const r: BugOriginReport = { byAgent: {}, byModel: {}, byStepKind: {}, unconfirmed: { bugs: 0, fixUsd: 0 }, unknown: { bugs: 0, fixUsd: 0 }, unattributed: { bugs: 0, fixUsd: 0 } };
  const byId = new Map(i.cards.map((c) => [c.id, c]));
  const bump = (b: Bucket, usd: number, declined: boolean, reworks: number): void => { b.bugs += 1; b.fixUsd += usd; if (declined) b.declined += 1; b.reworks += reworks; };
  for (const c of i.cards) {
    const o = c.bugOrigin;
    if (!o || typeof o !== 'object') continue;
    const usd = i.cardUsd.get(c.id) ?? 0;
    if (o.confirmed === undefined) { add(o.unknown !== undefined ? r.unknown : r.unconfirmed, usd); continue; }
    // A confirmed commit the filing did not list (the worker found it further back) is mapped through the commit index.
    const hit = (o.candidates ?? []).find((x) => x.sha === o.confirmed) ?? i.resolve?.(o, o.confirmed) ?? null;
    if (!hit || !hit.agent) { add(r.unattributed, usd); continue; }
    const declined = o.declinedCard !== undefined;
    const reworks = declined ? (byId.get(o.declinedCard as string)?.sendBackHistory?.length ?? 0) : 0;
    const id = i.mapId?.(hit.agent) ?? hit.agent;
    const agent = (r.byAgent[id] ??= { ...empty(), ownUsd: i.agentUsd.get(id) ?? 0 });
    bump(agent, usd, declined, reworks);
    if (hit.model) bump((r.byModel[hit.model] ??= empty()), usd, declined, reworks);
    if (hit.stepKind) bump((r.byStepKind[hit.stepKind] ??= empty()), usd, declined, reworks);
  }
  return r;
}

type SpendCard = { id: string; models?: Array<{ session?: unknown }> };

/** A card's spend is the lifetime usd of the sessions in its models[]; an agent's is its lifetime ledger total. */
export function foldSpend(ledgerText: string, cards: readonly SpendCard[], mapId: (id: string) => string = (id) => id): { cardUsd: Map<string, number>; agentUsd: Map<string, number> } {
  const bySession = lifetimeUsdBySessionFromLedger(ledgerText, mapId);
  const cardUsd = new Map<string, number>();
  for (const c of cards) {
    const sessions = new Set((c.models ?? []).map((m) => m?.session).filter((s): s is string => typeof s === 'string' && s !== ''));
    cardUsd.set(c.id, [...sessions].reduce((n, s) => n + (bySession.get(s) ?? 0), 0));
  }
  return { cardUsd, agentUsd: lifetimeUsdFromLedger(ledgerText, mapId) };
}

/** The whole report from the hive files' text: tasks.json cards, cost-ledger.jsonl and log.jsonl. */
export function reportFromHive(i: { cards: readonly CardLike[]; ledgerText: string; logText: string; git?: OriginGit; mapId?: (id: string) => string }): BugOriginReport {
  const git = i.git ?? defaultOriginGit;
  const { cardUsd, agentUsd } = foldSpend(i.ledgerText, i.cards as unknown as readonly SpendCard[], i.mapId);
  const links = mergeLinksOf(i.cards);
  const info = cardInfoFrom(i.cards, i.logText);
  const indexes = new Map<string, ReturnType<typeof buildCommitIndex>>();
  const resolve = (o: BugOrigin, sha: string): OriginCandidate | null => {
    if (!o.repo || !o.target) return null;
    const key = `${o.repo}\n${o.target}`;
    if (!indexes.has(key)) indexes.set(key, buildCommitIndex(links.filter((l) => l.repo === o.repo && l.target === o.target).slice(-ORIGIN_INDEX_LINKS), git));
    return resolveOrigin(sha, indexes.get(key) as ReturnType<typeof buildCommitIndex>, info);
  };
  return buildBugOriginReport({ cards: i.cards, cardUsd, agentUsd, resolve, mapId: i.mapId });
}
