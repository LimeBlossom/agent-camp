import { ABSENT, NEVER_READ, NOTHING_FOUND, NOT_READ, searchOldValues, type SweepPlaces } from './oldValueSweep';

// The answer of hive-old-value as text. Exit 0: the search ran and found nothing in what it read. 1: it found uses. 2: nothing
// found, and a listed place could not be read or did not finish. No answer says that nothing is left: it names what was read.

export interface OldValueReport { code: 0 | 1 | 2; text: string }

export async function oldValueReport(places: SweepPlaces, values: readonly string[], o: { limitMs?: number } = {}): Promise<OldValueReport> {
  const found = await searchOldValues(places, { values, ...o });
  const out: string[] = [];
  const byPlace = new Map<string, typeof found.missed>();
  for (const item of found.missed) byPlace.set(item.place, [...(byPlace.get(item.place) ?? []), item]);
  for (const [place, items] of byPlace) {
    out.push(`${place}:`);
    for (const item of items) for (const l of item.lines ?? []) out.push(l.line ? `  ${item.path}:${l.line}: ${l.text}` : `  ${item.path}: ${l.text || l.value}`);
  }
  if (!found.missed.length) out.push(NOTHING_FOUND);
  out.push('', `Places read: ${found.read.join(', ') || 'none'}`);
  const rows = (items: typeof found.unsearched): string[] => items.map((u) => `  ${u.place}: ${u.path} (${u.why === ABSENT ? 'does not exist' : u.why})`);
  const failed = found.unsearched.filter((u) => u.failed);
  if (failed.length) out.push('Could not be read, or did not finish:', ...rows(failed));
  const cut = found.uncounted.length ? `, not all counted: ${found.uncounted.join(', ')}` : '';
  out.push('', `In history, which may keep it: ${found.history.length}${cut}`);
  const passed = (why: string): number => found.leftOut.filter((l) => l.as === 'fixed' && l.why === why).length;
  out.push(`Never read: ${NEVER_READ.map((why) => `${why} (${passed(why)})`).join(', ')}, binary files (not counted)`);
  const unread = found.unsearched.filter((u) => !u.failed && u.why !== NOT_READ);
  if (unread.length) out.push('', 'Not searched:', ...rows(unread));
  return { code: found.missed.length ? 1 : failed.length ? 2 : 0, text: out.join('\n') + '\n' };
}
