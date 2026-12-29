/** The pictures and videos an ask to Lime carries: checked, copied where his views serve media, and embedded. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { IMAGE_EXT } from './askImageLabels';
import { imageReadabilityError } from './askImageReadability';
import { MEDIA_REFS } from './visualVerdict';

/** The judged still an ask carries (Snivy's PASS). Its question counts for the size test, as it did when the PASS was recorded. */
export interface JudgedStill {
  imagePath: string;
  question: string;
  /** Who put the image in the ask, when the caller did not: a refusal then names the judged image, not one the caller passed. */
  addedBy?: 'ask_lime' | 'the harness';
}

/** Why an ask cannot carry the image at `file`, or null. The judged still is checked with its own question as well as the ask's. */
function askImageError(file: string, questionMd: string, judged?: JudgedStill): string | null {
  if (!judged || path.normalize(file) !== path.normalize(judged.imagePath)) return imageReadabilityError(file, questionMd);
  const error = imageReadabilityError(file, `${questionMd}\n${judged.question}`);
  if (!error || !judged.addedBy) return error;
  return `${judged.addedBy} added ${judged.imagePath} to this ask because Snivy's visual PASS judged it, and that image is refused, not one you passed; only a new visual_verdict PASS on another image replaces it. ${error}`;
}

export interface CopyAndEmbedOptions {
  hiveRoot: string;
  agentId: string;
  questionMd: string;
  images?: string[];
  videos?: string[];
  /** Images taken from the card, which the caller did not pass and cannot drop: an unreadable one is left out, and a label already used gets a number. */
  cardImages?: string[];
  /** ask_lime only: refuse an image Lime cannot read text in. Card results (resultsAppend) are not checked. */
  refuseUnreadable?: boolean;
  /** The judged still an ask carries; checked with its own question (see askImageError). */
  judged?: JudgedStill;
  copyFn?: (src: string, dest: string) => void;
  mkdirFn?: (dir: string) => void;
}

export interface CopyAndEmbedResult {
  formattedMd: string;
  copiedPaths: string[];
  /** Why each card image was left out. */
  leftOut: string[];
}

/** `base`, or `base 2`, `base 3`... when the ask already shows a picture under that label. */
function freeLabel(base: string, md: string): string {
  let label = base;
  for (let n = 2; md.includes(`![${label}](`); n++) label = `${base} ${n}`;
  return label;
}

/** shots/<basename> while that name is free or already holds these bytes; otherwise <stem>-<content hash><ext>, so a copy never replaces a shot an open ask still shows. */
function shotDest(shotsDir: string, src: string): string {
  const bytes = fs.readFileSync(src);
  const plain = path.join(shotsDir, path.basename(src));
  if (!fs.existsSync(plain) || fs.readFileSync(plain).equals(bytes)) return plain;
  const ext = path.extname(src);
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, SHOT_HASH_CHARS);
  return path.join(shotsDir, `${path.basename(src, ext)}-${hash}${ext}`);
}

const SHOT_HASH_CHARS = 12;

/** Copies images/videos to hive/agents/<id>/shots, embeds images as ![alt](dest) and videos as backticked absolute paths. */
export function copyAndEmbedImages(opts: CopyAndEmbedOptions): CopyAndEmbedResult {
  const copyFn = opts.copyFn ?? ((s, d) => fs.copyFileSync(s, d));
  const mkdirFn = opts.mkdirFn ?? ((d) => { fs.mkdirSync(d, { recursive: true }); });
  const images = opts.images ?? [];
  const videos = opts.videos ?? [];
  const cardImages = opts.cardImages ?? [];
  if (!images.length && !videos.length && !cardImages.length) return { formattedMd: opts.questionMd, copiedPaths: [], leftOut: [] };

  const shotsDir = path.join(opts.hiveRoot, 'agents', opts.agentId, 'shots');
  mkdirFn(shotsDir);

  const copiedPaths: string[] = [];
  const embeds: string[] = [];
  const leftOut: string[] = [];
  const embedImage = (src: string, label: string): void => {
    const dest = shotDest(shotsDir, src);
    copyFn(src, dest);
    copiedPaths.push(dest);
    embeds.push(`![${label}](${dest})`);
  };
  const stem = (src: string): string => path.basename(src, path.extname(src));

  for (const src of images) {
    if (!IMAGE_EXT.test(src)) throw new Error(`Not an image file: ${src}`);
    const unreadable = opts.refuseUnreadable ? askImageError(src, opts.questionMd, opts.judged) : null;
    if (unreadable) throw new Error(unreadable);
    embedImage(src, stem(src));
  }

  for (const src of cardImages) {
    const unreadable = IMAGE_EXT.test(src) ? askImageError(src, opts.questionMd, opts.judged) : `Not an image file: ${src}`;
    if (unreadable) leftOut.push(unreadable);
    else embedImage(src, freeLabel(stem(src), [opts.questionMd, ...embeds].join('\n')));
  }

  for (const src of videos) {
    const dest = shotDest(shotsDir, src);
    copyFn(src, dest);
    copiedPaths.push(dest);
    embeds.push(`\`${dest}\``);
  }

  if (!embeds.length) return { formattedMd: opts.questionMd, copiedPaths, leftOut };
  return { formattedMd: `${opts.questionMd.trimEnd()}\n\n${embeds.join('\n\n')}`, copiedPaths, leftOut };
}

const MEDIA_PATH_EXT = /\.(?:png|jpe?g|gif|webp|svg|mp4|m4v|webm|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;

/** The files an ask names with its images and its media refs, each resolved as relocateQuestionMedia resolves a ref, so spelling does not change which file it is. */
export function namedMediaPaths(hiveRoot: string, questionMd: string, images: string[]): Set<string> {
  const hive = hiveRoot.replace(/\/+$/, '');
  const named = new Set(images.map((p) => path.normalize(p)));
  for (const m of questionMd.matchAll(MEDIA_REFS)) {
    const ref = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!ref || !MEDIA_PATH_EXT.test(ref) || /^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
    named.add(ref.startsWith('/') ? path.normalize(ref) : path.join(hive, ref));
  }
  return named;
}

/** The files in `paths` the ask does not carry yet, each picture once. A copy counts as carried: the Boss's mail names copies in shots/, the card names the originals. */
export function unnamedMedia(paths: string[], named: Set<string>): string[] {
  const carried = [...named].filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p));
  return paths.map((p) => path.normalize(p)).filter((p) => {
    if (named.has(p)) return false;
    const own = fs.readFileSync(p);
    if (carried.some((bytes) => bytes.equals(own))) return false;
    carried.push(own);
    return true;
  });
}

export interface RelocateMediaOptions {
  hiveRoot: string;
  agentId: string;
  cardId: string;
  questionMd: string;
  /** The judged still, when the ask carries it: a picture the question names is checked as the ask checks it. */
  judged?: JudgedStill;
  existsFn?: (p: string) => boolean;
  copyFn?: (src: string, dest: string) => void;
  mkdirFn?: (dir: string) => void;
}

/** Lime's views serve media from card-attachments/<card>/ and agents/<id>/shots/. Any other local picture, video or sound the question names is copied into card-attachments/<card>/ and relinked; one that does not exist is an error. */
export function relocateQuestionMedia(opts: RelocateMediaOptions): { questionMd: string; error?: string } {
  const exists = opts.existsFn ?? ((p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const copyFn = opts.copyFn ?? ((s: string, d: string) => fs.copyFileSync(s, d));
  const mkdirFn = opts.mkdirFn ?? ((d: string) => { fs.mkdirSync(d, { recursive: true }); });
  const hive = opts.hiveRoot.replace(/\/+$/, '');
  const attachDir = path.join(hive, 'card-attachments', opts.cardId.trim());
  const served = [path.join(hive, 'card-attachments') + path.sep, path.join(hive, 'agents', opts.agentId, 'shots') + path.sep];
  const moved = new Map<string, string>();
  const taken = new Set<string>();
  let error: string | undefined;
  const out = opts.questionMd.replace(MEDIA_REFS, (whole: string, a?: string, b?: string, c?: string) => {
    const ref = (a ?? b ?? c ?? '').trim();
    if (error || !ref || !MEDIA_PATH_EXT.test(ref) || /^[a-z][a-z0-9+.-]*:/i.test(ref)) return whole;
    const abs = ref.startsWith('/') ? path.normalize(ref) : path.join(hive, ref);
    if (IMAGE_EXT.test(abs)) {
      const unreadable = askImageError(abs, opts.questionMd, opts.judged);
      if (unreadable) { error = unreadable; return whole; }
    }
    if (served.some((r) => abs.startsWith(r))) return whole;
    let dest = moved.get(abs);
    if (!dest) {
      if (!exists(abs)) {
        error = `${ref} is not a file that exists. Lime can only see media under card-attachments/${opts.cardId.trim()}/ (or the images / videos arguments); put the file there or pass it as images / videos.`;
        return whole;
      }
      const ext = path.extname(abs);
      const stem = path.basename(abs, ext);
      let n = 1;
      dest = path.join(attachDir, `${stem}${ext}`);
      while (taken.has(dest) || (exists(dest) && dest !== abs)) dest = path.join(attachDir, `${stem}-${++n}${ext}`);
      taken.add(dest);
      mkdirFn(attachDir);
      copyFn(abs, dest);
      moved.set(abs, dest);
    }
    return whole.split(ref).join(dest);
  });
  return error ? { questionMd: opts.questionMd, error } : { questionMd: out };
}
