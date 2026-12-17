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

/** The card's resolutions with `next` added (same resolved sha replaced), capped at GATE_RESOLUTIONS_KEPT. */
export function withGateResolution(card: { gateResolutions?: unknown } | null | undefined, next: GateResolution): GateResolution[] {
  return [...gateResolutionsOf(card).filter((r) => r.resolved !== next.resolved), next].slice(-GATE_RESOLUTIONS_KEPT);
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
