/** A conflict the merge gate resolved on a scratch copy (gateConflict.ts), kept on the card so the resolved head inherits the review
 *  and approval of the head it was resolved from. Electron-free: approvedMerge.ts and harnessFfMerge.ts read it. */

export interface GateResolution {
  /** The scratch tip the merge lands. */
  resolved: string;
  /** The worker tip it was resolved from; the worker's own ref still names this. */
  original: string;
  base: string;
  target: string;
  branch: string;
  /** The files whose conflicts the resolver edited. */
  files: string[];
  /** Set when the gate built these files from `resolved`'s own source (gateBuiltFiles.ts); unset means they may be one side's copy. */
  builtFiles?: string[];
  /** The gateBuiltFiles entry that built them, hashed: another command or source list makes the build stale. */
  builtWith?: string;
  /** Every built file whose content in `resolved` came from no merge: the branch's copy was taken, or the gate built it. */
  took?: string[];
  /** The inline reviewer passed it; a record is written only then. */
  verdict: { ok: true; why: string };
  resolvedAt: string;
}

/** Every gate rebase: rerere off, since a replayed resolution stops the rebase with nothing unmerged, which reads as no conflict. */
export const GATE_REBASE = ['-c', 'rerere.enabled=false', 'rebase'] as const;
export const GATE_REBASE_ARGS = [...GATE_REBASE, '--no-autostash', '--no-update-refs', '--rebase-merges', '--no-autosquash', '--no-fork-point'];

/** Records kept per card; the oldest fall off. */
export const GATE_RESOLUTIONS_KEPT = 5;
/** Longest original-to-resolved chain followed: a branch resolved again after the target moved again. */
const CHAIN_DEPTH_MAX = 4;
const FULL_SHA = /^[0-9a-f]{40}$/i;

function isResolution(v: unknown): v is GateResolution {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<GateResolution>;
  return typeof r.resolved === 'string' && FULL_SHA.test(r.resolved) && typeof r.original === 'string' && FULL_SHA.test(r.original)
    && !!r.verdict && r.verdict.ok === true;
}

/** The valid gate resolutions recorded on a card. */
export function gateResolutionsOf(card: { gateResolutions?: unknown } | null | undefined): GateResolution[] {
  const list = card?.gateResolutions;
  return Array.isArray(list) ? list.filter(isResolution) : [];
}

/** The resolutions that still hold while `builtFiles` are the repo's built files. A file in `took` that is no longer one was
 *  never merged, so its record can be neither reused nor replayed. */
export function standingResolutions(list: readonly GateResolution[], builtFiles: readonly string[]): GateResolution[] {
  return list.filter((r) => (r.took ?? []).every((f) => builtFiles.includes(f)));
}

/** `took` with more files added, each once. */
export const tookAlso = (took: readonly string[] | undefined, more: Iterable<string>): string[] => [...new Set([...(took ?? []), ...more])];

/** The card's resolutions with `next` added (same resolved sha replaced), capped at GATE_RESOLUTIONS_KEPT. */
export function withGateResolution(card: { gateResolutions?: unknown } | null | undefined, next: GateResolution): GateResolution[] {
  return [...gateResolutionsOf(card).filter((r) => r.resolved !== next.resolved), next].slice(-GATE_RESOLUTIONS_KEPT);
}

/** The merge gate rebased the worker head `from` and moved the worker's branch to the result, `to`. */
export interface GateRebase { from: string; to: string }

/** Rebases kept per card: enough for every target move while one card waits; the oldest fall off. */
const GATE_REBASES_KEPT = 50;

function gateRebasesOf(card: { gateRebases?: unknown } | null | undefined): GateRebase[] {
  const list = card?.gateRebases;
  return Array.isArray(list) ? list.filter((r): r is GateRebase => FULL_SHA.test(String(r?.from)) && FULL_SHA.test(String(r?.to))) : [];
}

/** The card's gate rebases with `next` added, capped at GATE_REBASES_KEPT. */
export function withGateRebase(card: { gateRebases?: unknown } | null | undefined, next: GateRebase): GateRebase[] {
  return [...gateRebasesOf(card).filter((r) => r.to !== next.to), next].slice(-GATE_REBASES_KEPT);
}

/** `head` and every head the merge gate made it from, by the resolutions and rebases on the card, nearest first. */
export function gateOriginsOf(card: { gateResolutions?: unknown; gateRebases?: unknown }, head: string): string[] {
  const from = new Map([...gateResolutionsOf(card).map((r) => [r.resolved, r.original]), ...gateRebasesOf(card).map((r) => [r.to, r.from])]
    .map(([to, was]) => [to.toLowerCase(), was.toLowerCase()] as const));
  const chain = [head.toLowerCase()];
  for (let at = from.get(chain[0]); at && !chain.includes(at); at = from.get(at)) chain.push(at);
  return chain;
}

/** A PASS judged at `judged` was voided at `head` only because the new base changed files the branch also changes. */
export interface GateLook { judged: string; head: string }

/** Names the owed look when the merge gate made `state` from the judged head, through the head that lost the PASS: one look
 *  capture there is owed, not counted. A worker's own commit, or uncommitted work, is in no gate move and counts. */
export function gateLookOwedAt(card: { gateLookOwed?: unknown; gateResolutions?: unknown; gateRebases?: unknown } | null | undefined, state: string): string | undefined {
  const owed = card?.gateLookOwed as GateLook | undefined;
  if (!card || !owed?.judged || !owed.head) return undefined;
  const chain = gateOriginsOf(card, state);
  return chain.includes(owed.head.toLowerCase()) && chain.includes(owed.judged.toLowerCase()) ? `${owed.judged}:${owed.head}` : undefined;
}

/** The heads `tip` was resolved from, nearest first: the original of the resolution that produced `tip`, then of the one that
 *  produced that original, and so on. Empty when `tip` is no recorded resolution. */
export function resolvedFromChain(resolutions: readonly GateResolution[], tip: string): string[] {
  const chain: string[] = [];
  let at = tip.toLowerCase();
  for (let depth = 0; depth < CHAIN_DEPTH_MAX; depth++) {
    const found = resolutions.find((r) => r.resolved.toLowerCase() === at);
    if (!found || chain.includes(found.original.toLowerCase())) break;
    at = found.original.toLowerCase();
    chain.push(at);
  }
  return chain;
}
