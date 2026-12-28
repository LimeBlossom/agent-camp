/**
 * Does an ask open without saying what it is about ("Backlog this investigation, or research it now?")? Lime reads asks
 * on the board without the card, so a subject that only points at the card is unreadable. Fixed word lists, no model
 * call. After changing one, run scripts/ask-subject-replay.cjs over the live board: every hit is a refused ask.
 *
 * The opener is refused only when it points at something AND every word in it is on these lists. One unlisted word may
 * be the name of the thing, so a missing word lets a vague ask through and never stops a clear one.
 */

const words = (s: string): string[] => s.trim().split(/\s+/);

/** Stand for a thing without naming it. */
const POINTERS = new Set(words('it this that these those them they above'));

/** Nouns that say "the card's subject" and nothing more; with "the" in front they point too. */
const EMPTY_NOUNS = new Set(words(`
  card cards change changes finding findings fix fixes idea ideas investigation investigations issue issues item items
  matter plan plans proposal proposals request requests suggestion suggestions task tasks thing things ticket tickets
  topic topics work`));

/** Grammar, timing and the verbs an ask puts in front of its subject. */
const FRAME_WORDS = new Set(words(`
  a an the and or nor but if so as at by for from in into of off on onto out over to up with without back
  i we you us me my our your do does did is are was were be been being has have had
  should shall can cannot could would will may might must not no yes
  what when where which who why how whether
  now later today tomorrow first next then instead anyway still yet again already also just only too soon here there
  after all before ok okay fine good ready done right worth enough
  accept add allow apply approve archive backlog block build cancel choose close confirm continue decide defer delete
  drop expand file finish get give go ahead hold implement investigate keep leave let look like lower make merge move
  need park pause pick postpone prioritize proceed publish push put queue raise redo reject release remove reopen research resume
  retry revert review run schedule see send shelve ship skip split start stop take test try undo use wait want`));

/** A quoted or backticked span, which is a name whatever its words. An apostrophe inside a word opens nothing. */
const QUOTED_NAME = /(?<![\p{L}\p{N}])(?:'[^'\n]+'|‘[^’\n]+’|"[^"\n]+"|“[^”\n]+”|`[^`\n]+`)(?![\p{L}\p{N}])/u;

/** A dotted number ("1.0") is a version, which names a release. A bare one ("500", "#646") names nothing. */
const VERSION_NAME = /(?<![\p{L}\p{N}])\d+(?:\.\d+)+(?![\p{L}\p{N}])/u;

/** Negatives whose stem is not the word once "n't" is cut: "can't" would leave "ca", which reads as a name. */
const NEGATIVES: Record<string, string> = { can: 'can', won: 'will', shan: 'shall', ain: 'is' };

/** The bold run an ask opens with, or its first line when a raw patch left the bold out. */
function opener(q: string): string {
  const t = q.trim();
  return /^\*\*([^*\n]+)\*\*/.exec(t)?.[1] ?? t.split('\n', 1)[0];
}

/** Why this question cannot be read without its card, or null. Anything but text is left to the caller's own check. */
export function undefinedSubjectError(q: unknown): string | null {
  if (typeof q !== 'string') return null;
  const first = opener(q);
  const plain = first.toLowerCase().replace(/(?<!\p{L})(can|won|shan|ain)['’]t(?!\p{L})/gu, (_, stem: string) => NEGATIVES[stem]);
  const said: string[] = plain.replace(/(?<=\p{L})(?:n['’]t\b|['’]\p{L}+)/gu, '').match(/\p{L}[\p{L}\p{N}]*/gu) ?? [];
  const points = said.some((w, i) => POINTERS.has(w) || (EMPTY_NOUNS.has(w) && said[i - 1] === 'the'));
  if (!points || QUOTED_NAME.test(first) || VERSION_NAME.test(first) || !said.every((w) => POINTERS.has(w) || EMPTY_NOUNS.has(w) || FRAME_WORDS.has(w))) return null;
  return `The question never says what it is about: "${first.trim()}". Lime reads it on the board without the card, so name the thing in plain words inside the bold first sentence, e.g. "Research moving the game's text into translation files now, or backlog it?".`;
}
