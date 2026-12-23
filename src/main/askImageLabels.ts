/** Labels on the pictures of a decision for Lime. */

export const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const IMAGE_REFS = /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)|`([^`\s]+)`/g;

/** Card 2220: Lime tells the pictures of a decision apart by their labels (the alt text, shown
 *  under each picture). Two or more pictures need a distinct, non-empty label each. */
export function unlabeledImagesError(md: string): string | undefined {
  const pictured = new Set<string>();
  const refs: { src: string; label: string | null }[] = [];
  for (const m of md.matchAll(IMAGE_REFS)) {
    if (m[4] !== undefined) refs.push({ src: m[4].trim(), label: null });
    else {
      const src = (m[2] ?? m[3]).trim();
      pictured.add(src);
      refs.push({ src, label: m[1].trim() });
    }
  }
  // A backticked copy of a pictured path is copyable text, not another picture.
  const labels = refs.filter((r) => IMAGE_EXT.test(r.src) && (r.label !== null || !pictured.has(r.src))).map((r) => r.label ?? '');
  if (labels.length < 2) return undefined;
  const missing = labels.filter((l) => !l).length;
  const repeated = [...new Set(labels.filter((l, i) => l && labels.indexOf(l) !== i))];
  if (!missing && !repeated.length) return undefined;
  const why = [missing ? `${missing} without a label` : '', repeated.length ? `label repeated: ${repeated.join(', ')}` : ''].filter(Boolean).join('; ');
  return `This decision shows ${labels.length} images (${why}). Give each a distinct label as its alt text, e.g. ![A merged](a.png) and ![B split](b.png); it shows under the picture. Attached images take their file name as the label.`;
}
