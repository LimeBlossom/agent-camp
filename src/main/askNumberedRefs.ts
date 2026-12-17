/** Numbered references ("items 3 and 4") in an ask need their list in the same ask. */

/** "items 3 and 4", "step 2", "options 1-3": a numbered reference into a list. Prose only. */
export const NUMBERED_REF = /\b(?:items?|steps?|findings?|points?|options?)\s+#?(\d+(?:\s*(?:,|and|&|or|-|\u2013|\u2014|to)\s*#?\d+)*)/gi;
/** A list line of this ask: "3.", "3)", "**3.**", "- 3.", "Option 3:". */
export const LIST_NUMBER = /^[ \t]*(?:[-*>][ \t]*)?(?:\*\*|__)?\(?(?:(?:item|step|finding|point|option)s?[ \t]*)?#?(\d+)(?:\*\*|__)?(?:[.):]|[ \t]+[-\u2013\u2014][ \t])/i;
/** A heading or hash list line: "### Step 3 Drop", "#3 Foo". */
export const HASH_NUMBER = /^[ \t]*(?:#{1,6}[ \t]*(?:(?:item|step|finding|point|option)s?[ \t]*)?#?|#)(\d+)\b/i;
const MAX_RANGE = 50;

/** Numbers a reference names; "3-5", "3 to 5" give 3, 4, 5. A reversed or huge range is left unchecked (allow when in doubt). */
export function refNumbers(group: string): number[] {
  const out: number[] = [];
  for (const m of group.matchAll(/\d+/g)) {
    const n = Number(m[0]);
    const prev = out.length ? out[out.length - 1] : null;
    const range = prev !== null && /(?:-|\u2013|\u2014|\bto)\s*#?$/i.test(group.slice(0, m.index));
    if (!range) out.push(n);
    else if (n > prev && n - prev <= MAX_RANGE) for (let k = prev + 1; k <= n; k++) out.push(k);
  }
  return out;
}

/** Refuses prose that refers to numbered items it does not list. */
export function missingNumberedItems(prose: string[]): { valid: true } | { valid: false; error: string } {
  const shown = new Set<number>();
  for (const line of prose) { const m = LIST_NUMBER.exec(line) ?? HASH_NUMBER.exec(line); if (m) shown.add(Number(m[1])); }
  for (const m of prose.join('\n').matchAll(NUMBERED_REF)) {
    const missing = [...new Set(refNumbers(m[1]))].filter((n) => !shown.has(n));
    if (missing.length) return { valid: false, error: `The ask refers to "${m[0].trim()}" but does not list ${missing.length > 1 ? 'items' : 'item'} ${missing.join(', ')}; Lime cannot see that list. Write ${missing.length > 1 ? 'them' : 'it'} out in the ask (a line starting "${missing[0]}."), or name the thing instead of its number.` };
  }
  return { valid: true };
}
