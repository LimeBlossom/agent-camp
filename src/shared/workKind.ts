/** What a card or spawn-request is doing (Lime, 2026-11-19). Optional on both; absent
 *  matches no engine reservation, so unknown work is never reserved work. */
export const WORK_KINDS = ['code', 'visual-judgment', 'image-making', 'video', 'splat', 'research', 'writing', 'design', 'game-design', 'neural-net', 'coverage'] as const;
export type WorkKind = typeof WORK_KINDS[number];

export function isWorkKind(v: unknown): v is WorkKind {
  return typeof v === 'string' && (WORK_KINDS as readonly string[]).includes(v);
}

/** Unit-art kinds that walk top tier automatically; config artProvider pins them to one provider (Lime 2026-12-11). */
export const ART_WORK_KINDS = ['splat', 'visual-judgment', 'image-making'] as const satisfies readonly WorkKind[];

export function isArtWorkKind(v: unknown): v is typeof ART_WORK_KINDS[number] {
  return typeof v === 'string' && (ART_WORK_KINDS as readonly string[]).includes(v);
}

/** Every worker's standing rule (Lime 11-22). Boss-facing prose points at it with VISUAL_CHECK_POINTER. */
export const VISUAL_CHECK_TIERS = 'VISUAL CHECKS, three tiers: (1) measurable (clipping, foot slide, mask parity): write a script guard that exits 1. (2) factual yes/no a script cannot easily answer: look yourself (Read the image) or use your own subagent; do not route through Camp or shell out to codex. (3) taste (does it read, which look is better): Snivy via a card or message. Check your own stills/videos, crop tight for phone, final paths in your done.';

export const VISUAL_CHECK_POINTER = 'the worker runs that check itself by its VISUAL CHECKS tiers: a script guard first, its own eyes or subagent next, Snivy only for taste';

/** Kind descriptions for the Boss's card tools and spawn prompt. */
export const WORK_KIND_GUIDE = `${WORK_KINDS.join(', ')}. Unit-art deliverables (splat/sprite export, felt/material settings, holdout/silhouette parity, look tuning) take an art kind (${ART_WORK_KINDS.join(', ')}) even when the work is Python/Blender; a mixed card gets steps (each with its own kind) rather than tagging unit-art work as code. visual-judgment and image-making are only for work whose deliverable is the worker's own judgment of a look or the images it makes; code with a visual check is code (${VISUAL_CHECK_POINTER}). writing is player text, store and social copy, and docs or write-ups for people to read; it is not an art kind. neural-net is any neural network work (training, models, inference) on any project; it goes only to the neural-net worker, so use assignment pool and never tag it code. design is a step before tests on a card that adds stored state or a lifecycle path (merge, close, claim, release, triage, wake): {"title":"design","kind":"design"}; Camp reviews its state | path | test table. game-design is any step that proposes or weighs mechanics, abilities, gear, enemies, balance or progression for a game. game-design and writing never run on Sonnet. coverage is a tests step for behaviour already shipped: {"title":"tests","kind":"coverage"}; its tests must PASS on the merge base (the testsReady base check refuses a failing one), and a card of kind coverage is that one step. Reserved engines are kept for their kinds`;

/** Game projects whose unit-art pipeline cards must not be tagged kind "code" without kindReason. */
export const ART_KIND_PROJECTS = new Set(['WWR', 'HoverboardHostile', 'ChillSeekers']);

const ART_KIND_KEYWORD = /(?:^|[^a-z])(splat|felt|sprite|strip|export)/i;

/** Refuses kind "code" on WWR/HoverboardHostile/ChillSeekers cards whose title or description names
 *  splat, felt, sprite, strip or export, unless a non-empty kindReason is set. */
export function artCodeKindError(card: {
  project?: unknown;
  title?: unknown;
  description?: unknown;
  kind?: unknown;
  kindReason?: unknown;
  steps?: unknown;
}): string | undefined {
  if (card.kind !== 'code') return undefined;
  if (everyStepHasKind(card.steps)) return undefined; // each step's own kind says what the work is
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  if (!ART_KIND_PROJECTS.has(project)) return undefined;
  if (typeof card.kindReason === 'string' && card.kindReason.trim().length > 0) return undefined;
  const haystack = `${typeof card.title === 'string' ? card.title : ''}\n${typeof card.description === 'string' ? card.description : ''}`;
  const m = ART_KIND_KEYWORD.exec(haystack);
  if (!m) return undefined;
  return `kind "code" refused on ${project} card naming "${m[1].toLowerCase()}" (unit-art deliverables take an art kind such as ${ART_WORK_KINDS.join(', ')} even when the work is Python/Blender; pass kindReason to override if this card is genuinely non-art code)`;
}

const RETIRED_KINDS: Record<string, string> = {
  visual: 'kind "visual" was split into visual-judgment (the worker\'s own judgment of a look is the deliverable) and image-making; a visual check is code, so code with a yes/no look check is kind code'
};

/** Why `v` is not a work kind, or undefined when it is one. */
export function workKindError(v: unknown): string | undefined {
  if (isWorkKind(v)) return undefined;
  const retired = typeof v === 'string' ? RETIRED_KINDS[v] : undefined;
  return `kind must be one of ${WORK_KINDS.join(', ')}${retired ? ` (${retired})` : ''}`;
}

const IMAGE_WORKER_ROUTE = 'spawn an image worker with engines ["codex@50"] (or the agy image-generator route) instead, or pass kindReason to override';

/** Refuses kind image-making on a Claude engine (Lime 2026-11-28: concept art is cheaper from an
 *  image generator), unless a non-empty kindReason is set. `claude` says the engine is Claude. */
export function imageMakingEngineError(x: { kind?: unknown; claude: boolean; kindReason?: unknown; who: string }): string | undefined {
  if (x.kind !== 'image-making' || !x.claude) return undefined;
  if (typeof x.kindReason === 'string' && x.kindReason.trim().length > 0) return undefined;
  return `kind image-making refused on ${x.who}, which runs on a Claude engine: ${IMAGE_WORKER_ROUTE}`;
}

/** Art words for a card with no art kind: whole words only, and "felt" only beside an art noun (prose "I felt the
 *  old flow was slow" is not an art card). */
const ART_NAMED = /\b(?:splats?|sprites?|felt\s+(?:icons?|strips?|looks?|materials?|splats?|sprites?|textures?))\b/i;

/** One segment of a slash token that is an art word. */
const ART_SEGMENT = /^(?:splats?|sprites?|felt|icons?|strips?|textures?|materials?)$/i;

/** Any token holding a slash or backslash. */
const SLASH_TOKEN = /\S*[\\/]\S*/g;

/** Code spans in prose: backticked text, member access (Sprite.offset, x.sprite), calls (spriteOffset()) and ::/-> paths.
 *  A card that names a code identifier is not naming art, so these are blanked before the art-word match. */
const CODE_SPAN = /`[^`]*`|\b\w+(?:(?:\.|::|->)\w+)+|\b[A-Za-z_]\w*\(\)/g;

/** Leading and trailing punctuation on a token or segment: "(splat/sprite)." reads as "splat/sprite". */
const EDGE_PUNCT = /^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g;

/** A slash token is prose only when it has no backslash and EVERY forward-slash segment is an art word once its edge
 *  punctuation is removed ("splat/sprite work", "(felt/splat).", "splat/sprite,"). Any other slash token is a path
 *  (Tools/splat, Tools/SplatSprites/concepts, Assets/Sprites/x.png, ./x, Assets\\Splat\\Sprites) naming a folder or file:
 *  housekeeping, not art work, so it is stripped before the art-word match. A backslash token is always a path. */
function isProseSlashToken(token: string): boolean {
  if (token.includes('\\')) return false;
  const core = token.replace(EDGE_PUNCT, '');
  return core.split('/').every((segment) => ART_SEGMENT.test(segment.replace(EDGE_PUNCT, '')));
}

/** True when steps is a non-empty array and every step carries a work kind of its own. */
function everyStepHasKind(steps: unknown): boolean {
  return Array.isArray(steps) && steps.length > 0 && steps.every((s) => s && typeof s === 'object' && isWorkKind((s as { kind?: unknown }).kind));
}

/** A WWR/HoverboardHostile/ChillSeekers card whose title or description names felt, splat or sprite work. A hint only:
 *  it never makes a card art (artKindHintError asks for a kind instead). */
export function namesArtWork(card: { project?: unknown; title?: unknown; description?: unknown }): boolean {
  const project = typeof card.project === 'string' ? card.project.trim() : '';
  if (!ART_KIND_PROJECTS.has(project)) return false;
  const text = `${typeof card.title === 'string' ? card.title : ''}\n${typeof card.description === 'string' ? card.description : ''}`;
  return ART_NAMED.test(text.replace(SLASH_TOKEN, (token) => (isProseSlashToken(token) ? token : ' ')).replace(CODE_SPAN, ' '));
}

/** Lime 2026-12-05: "felt requires hard". A card is an art card when its kind or any step kind is an art kind;
 *  words in its title or description never make it one (card art-keyword-false-hit). */
export function isArtCard(card: { kind?: unknown; steps?: unknown }): boolean {
  if (isArtWorkKind(card.kind)) return true;
  return Array.isArray(card.steps) && card.steps.some((s) => s && typeof s === 'object' && isArtWorkKind((s as { kind?: unknown }).kind));
}

/** A card with a look to judge: an art card, or one whose kind or any step kind is video. */
export function hasLookStep(card: { kind?: unknown; steps?: unknown }): boolean {
  if (isArtCard(card) || card.kind === 'video') return true;
  return Array.isArray(card.steps) && card.steps.some((s) => s && typeof s === 'object' && (s as { kind?: unknown }).kind === 'video');
}

/** Asks for a kind on a new card that names art work but says nothing about what kind of work it is: no card kind,
 *  no kindReason, and no steps or some step without a kind. undefined when the card answers it or names no art. */
export function artKindHintError(card: { kind?: unknown; kindReason?: unknown; steps?: unknown; project?: unknown; title?: unknown; description?: unknown }): string | undefined {
  if (card.kind !== undefined && card.kind !== null && card.kind !== '') return undefined;
  if (typeof card.kindReason === 'string' && card.kindReason.trim().length > 0) return undefined;
  if (isArtCard(card) || everyStepHasKind(card.steps)) return undefined;
  if (!namesArtWork(card)) return undefined;
  return `this ${String(card.project).trim()} card names felt, splat or sprite work but carries no kind: send kind (an art kind such as ${ART_WORK_KINDS.join(', ')} for art work, which runs hard per ${ART_HARD_RULING}; "code" for code-only work) on the card or on every step`;
}

export const ART_HARD_RULING = 'Lime 2026-12-05: "felt requires hard"';

/** Refuses a card or step difficulty below hard on an art card; undefined when fine or not an art card. */
export function artDifficultyError(card: { difficulty?: unknown; steps?: unknown } & Parameters<typeof isArtCard>[0]): string | undefined {
  if (!isArtCard(card)) return undefined;
  const steps = Array.isArray(card.steps) ? card.steps : [];
  const low = (d: unknown): boolean => d === 'easy' || d === 'normal';
  const isTests = (s: object): boolean => String((s as { title?: unknown }).title ?? '').trim().toLowerCase() === 'tests';
  const badStep = steps.findIndex((s) => s && typeof s === 'object' && !isTests(s) && low((s as { difficulty?: unknown }).difficulty));
  if (!low(card.difficulty) && badStep < 0) return undefined;
  const where = badStep >= 0 ? `steps[${badStep}] difficulty ${JSON.stringify((steps[badStep] as { difficulty?: unknown }).difficulty)}` : `difficulty ${JSON.stringify(card.difficulty)}`;
  return `${where} refused: an art card (an art kind or an art step) runs hard on every step but its tests step, which runs normal (${ART_HARD_RULING}). Send difficulty "hard" or leave it out.`;
}

/** Art outputs: an image file under an art path. A tests step must not carry them (the art step makes them). */
const ART_IMAGE = /\.(?:png|webp|jpe?g|exr|psd)$/i;
const ART_DIR = /(?:^|\/)(?:art|icons?|sprites?|strips?|textures?|felt|splats?)(?:\/|$)/i;
export function artOutputFiles(files: readonly string[]): string[] {
  return files.filter((f) => ART_IMAGE.test(f) && ART_DIR.test(f.replace(/\\/g, '/')));
}
