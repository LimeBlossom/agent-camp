/**
 * Card references as a person or agent types them: a full id (task-YYYYMMDDHHMMSS-NNNN), a bare card number
 * (NNNN), or a full id whose timestamp is wrong. The -NNNN suffix names the card when exactly one card on the
 * ledger carries it. A reference that is not one of those shapes, or that matches no card, is left as typed so
 * the caller's own "no card" refusal applies; an ambiguous one is refused with its candidates.
 */

const BARE_NUMBER = /^\d+$/;
const TIMESTAMPED = /^task-\d{14}-(\d+)$/;
const ID_SUFFIX = /-(\d+)$/;

/** The number a reference names, or undefined when it is not a bare number or a timestamped id. */
export function refSuffix(ref: string): string | undefined {
  if (BARE_NUMBER.test(ref)) return ref;
  return TIMESTAMPED.exec(ref)?.[1];
}

export type CardRefResolution =
  | { kind: 'exact' | 'resolved'; id: string }
  | { kind: 'unknown' }
  | { kind: 'ambiguous'; suffix: string; candidates: string[] };

/** A reference against the ids on the ledger: an exact id wins; otherwise the one card whose suffix matches. */
export function resolveCardRef(ref: string, ids: readonly string[]): CardRefResolution {
  if (ids.includes(ref)) return { kind: 'exact', id: ref };
  const suffix = refSuffix(ref);
  if (suffix === undefined) return { kind: 'unknown' };
  const candidates = ids.filter((id) => ID_SUFFIX.exec(id)?.[1] === suffix);
  if (candidates.length === 1) return { kind: 'resolved', id: candidates[0] };
  if (candidates.length > 1) return { kind: 'ambiguous', suffix, candidates };
  return { kind: 'unknown' };
}

export function ambiguousCardRefReason(ref: string, r: { suffix: string; candidates: string[] }): string {
  return `card ${ref} is ambiguous: ${r.candidates.length} cards end in -${r.suffix} (${r.candidates.join(', ')}); send the full id`;
}

/** A list of references (dependsOn, related) resolved to full ids; an ambiguous entry refuses the whole list. */
export function resolveCardRefList(refs: readonly string[], ids: readonly string[]): { ok: true; refs: string[] } | { ok: false; reason: string } {
  const out: string[] = [];
  for (const ref of refs) {
    const r = resolveCardRef(ref, ids);
    if (r.kind === 'ambiguous') return { ok: false, reason: ambiguousCardRefReason(ref, r) };
    out.push(r.kind === 'unknown' ? ref : r.id);
  }
  return { ok: true, refs: out };
}
