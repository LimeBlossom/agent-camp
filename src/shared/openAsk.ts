/** A card waiting on Lime: some humanQA entry has no answer and was not dismissed. */
export function hasOpenAsk(card: { humanQA?: unknown } | null | undefined): boolean {
  const qa = card?.humanQA;
  return Array.isArray(qa) && qa.some((e) => !!e && typeof (e as { q?: unknown }).q === 'string' && !(e as { a?: unknown }).a && !(e as { dismissedAt?: unknown }).dismissedAt);
}
