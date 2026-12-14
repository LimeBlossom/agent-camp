/**
 * Worker context savers (card task-20261208092826-2395). Camp's hook server applies these to
 * Claude workers (never the Boss, never Codex, whose hooks cannot replace output):
 * - excerptToolOutput: a top-level REPL or Bash output part over OUTPUT_PART_CAP_CHARS reaches
 *   the model as head + tail with a one-line marker naming a file that holds the whole text.
 *   Inner REPL calls (tool_use_id "repl_...") return their output to the script, so they stay whole.
 * - ImagePreviews: the first Read of a large PNG or JPEG in a session is swapped for a copy
 *   scaled to IMAGE_PREVIEW_MAX_EDGE; reading the same path again gets the original.
 * Every failure degrades to "no rewrite"; nothing here throws into a hook.
 */
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

/** Largest output part (chars) a worker sees whole. */
export const OUTPUT_PART_CAP_CHARS = 4000;
/** Longest path the cut marker names whole; a longer one keeps its end, so the marker plus the 800-char tail always fit the cap. */
const MARKER_PATH_MAX_CHARS = 2000;
/** Chars kept from the start and the end of a cut part. */
export const EXCERPT_HEAD_CHARS = 3000;
export const EXCERPT_TAIL_CHARS = 800;
/** Prefix of the temp file a hook shim saves an oversized output to (card 2458); Camp moves it
 *  into TOOL_OUTPUT_DIR, the one place saved outputs live. */
export const SHIM_SAVE_PREFIX = 'camp-hook-out-';
/** A cut lands on a line break when one is this close to the cut point. */
const LINE_SNAP_CHARS = 400;
/** Subfolder of the session scratchpad holding cut outputs whole. */
export const TOOL_OUTPUT_DIR = 'camp-tool-output';
/** A cut output left in the fallback dir (no session scratchpad to clear it) is deleted after this long. */
export const FALLBACK_OUTPUT_TTL_MS = 24 * 60 * 60 * 1000;
/** Lines an unranged Read of a spill file returns; keeps the read near OUTPUT_PART_CAP_CHARS. */
export const SPILL_READ_LIMIT_LINES = 60;
const INNER_CALL_PREFIX = 'repl_';
/** Response parts cut per tool; a dotted name reaches into a nested object (Read's file.content). */
export const CUT_PARTS: Record<string, readonly string[]> = {
  REPL: ['result', 'stdout', 'stderr'], Bash: ['stdout', 'stderr'], Grep: ['content'], Read: ['file.content']
};
/** A Bash command or REPL script carrying this token asks for its whole output (set it as an env var or a comment). */
export const FULL_OUTPUT_TOKEN = 'CAMP_FULL_OUTPUT=1';
/** Reads of these stay whole: the worker's own card and inbox files. */
const OWN_READ_PATH = /(?:^|[\\/])(?:inbox[\\/]|my-tasks\.md$|memory\.md$)/;
/** Command names that print the worker's own cards or inbox. */
const OWN_READ_COMMAND = /(?:^|[\s;&|(])(?:hive-card|hive-ack)(?=\s|$)/;
const getPart = (o: Record<string, unknown>, path: string): unknown => path.split('.').reduce<unknown>((a, k) => (isRecord(a) ? a[k] : undefined), o);
const setPart = (o: Record<string, unknown>, path: string, v: string): Record<string, unknown> => {
  const [h, ...rest] = path.split('.');
  if (!rest.length) return { ...o, [h]: v };
  return { ...o, [h]: setPart(o[h] as Record<string, unknown>, rest.join('.'), v) };
};

function exemptFromCut(p: ToolHookPayload): boolean {
  const input = isRecord(p.tool_input) ? p.tool_input : {};
  const text = [input.command, input.code, input.script].filter((x): x is string => typeof x === 'string').join('\n');
  if (text.includes(FULL_OUTPUT_TOKEN)) return true;
  if (p.tool_name === 'Bash' && OWN_READ_COMMAND.test(text)) return true;
  if (p.tool_name === 'Read' && typeof input.file_path === 'string') {
    // A spill file is opened on purpose, so a range of it comes back whole rather than being cut again.
    if (OWN_READ_PATH.test(input.file_path) || input.file_path.split(/[\\/]/).includes(TOOL_OUTPUT_DIR)) return true;
  }
  return false;
}

export interface ToolHookPayload {
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  scratchpad_dir?: string;
  permission_mode?: string;
  session_id?: string;
  agent_id?: string | null;
  /** Parts the shim cut to head + tail and saved whole (hookFrame.ts), by part name. */
  saved_output?: Record<string, { file?: string; chars?: number; lines?: number }>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'call';

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** Marker text for a cut, sized for the worst case (every number as wide as the whole text). */
function cutMarker(cutChars: number, total: number, cutLines: number, fullFile: string): string {
  const file = fullFile.length > MARKER_PATH_MAX_CHARS ? `…${fullFile.slice(-MARKER_PATH_MAX_CHARS)}` : fullFile;
  return `\n[camp: ${cutChars} of ${total} chars (${cutLines} lines) cut here; whole output: ${file} ]\n`;
}

/** Moves a shim's temp save into the output dir; false when it is not a shim save or cannot move. */
function adoptShimSave(from: unknown, to: string): boolean {
  if (!isShimSave(from)) return false;
  try {
    try { renameSync(from, to); } catch { copyFileSync(from, to); unlinkSync(from); }
    return true;
  } catch { return false; }
}

/** True when the path is a shim temp save directly in the OS temp dir. */
function isShimSave(from: unknown): from is string {
  return typeof from === 'string' && basename(from).startsWith(SHIM_SAVE_PREFIX) && join(tmpdir(), basename(from)) === from;
}

/** Deletes the shim temp saves a frame names; the saver calls it on every path that does not adopt them. */
export function discardShimSaves(saved: unknown, except: ReadonlySet<string> = new Set()): void {
  if (!isRecord(saved)) return;
  for (const [k, s] of Object.entries(saved)) {
    if (except.has(k) || !isRecord(s) || !isShimSave(s.file)) continue;
    try { unlinkSync(s.file); } catch { /* already gone */ }
  }
}

function excerpt(text: string, file: string): string {
  // The marker counts inside the cap: a long path shrinks the head instead of pushing past it.
  // One spare char covers a head cut that snaps forward onto a line break.
  const reserve = cutMarker(text.length, text.length, text.length, file).length + 1;
  let headEnd = Math.max(0, Math.min(EXCERPT_HEAD_CHARS, OUTPUT_PART_CAP_CHARS - EXCERPT_TAIL_CHARS - reserve));
  const nl = text.lastIndexOf('\n', headEnd);
  if (nl > headEnd - LINE_SNAP_CHARS && nl >= 0) headEnd = nl + 1;
  // Keep a surrogate pair (an emoji, say) whole on whichever side of the cut it starts.
  if (headEnd > 0 && isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd--;
  let tailStart = text.length - EXCERPT_TAIL_CHARS;
  const tnl = text.indexOf('\n', tailStart);
  if (tnl !== -1 && tnl < tailStart + LINE_SNAP_CHARS) tailStart = tnl + 1;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart++;
  const cutLines = text.slice(headEnd, tailStart).split('\n').length - 1;
  return text.slice(0, headEnd) + cutMarker(tailStart - headEnd, text.length, cutLines, file) + text.slice(tailStart);
}

/** Delete files in dir older than FALLBACK_OUTPUT_TTL_MS. Best effort; never throws. */
export function pruneOldOutputs(dir: string, now: number = Date.now()): void {
  try {
    for (const name of readdirSync(dir)) {
      try {
        const f = join(dir, name);
        if (now - statSync(f).mtimeMs > FALLBACK_OUTPUT_TTL_MS) unlinkSync(f);
      } catch { /* one stubborn file never blocks the rest */ }
    }
  } catch { /* dir missing */ }
}

/** A shim's head + tail (no marker) with the marker put back, kept inside the cap; total and
 *  lines describe the whole text, which only the saved file holds. */
function markShimCut(cutText: string, total: number, lines: number, file: string): string {
  const reserve = cutMarker(total, total, total, file).length;
  let headEnd = Math.max(0, Math.min(EXCERPT_HEAD_CHARS, OUTPUT_PART_CAP_CHARS - EXCERPT_TAIL_CHARS - reserve));
  if (headEnd > 0 && isHighSurrogate(cutText.charCodeAt(headEnd - 1))) headEnd--;
  const tail = cutText.slice(EXCERPT_HEAD_CHARS);
  const keptLines = (cutText.slice(0, headEnd) + tail).split('\n').length - 1;
  return cutText.slice(0, headEnd) + cutMarker(total - headEnd - tail.length, total, Math.max(0, lines - 1 - keptLines), file) + tail;
}

/** The tool response with each over-cap part cut, or null when nothing needs cutting or the
 *  whole text could not be saved (the original then goes through untouched). */
export function excerptToolOutput(p: ToolHookPayload, opts: { fallbackDir?: string; dir?: string } = {}): Record<string, unknown> | null {
  const adopted = new Set<string>();
  try {
    return excerptParts(p, opts, adopted);
  } catch {
    return null;
  } finally {
    discardShimSaves(p.saved_output, adopted);
  }
}

function excerptParts(p: ToolHookPayload, opts: { fallbackDir?: string; dir?: string }, adopted: Set<string>): Record<string, unknown> | null {
  {
    const parts = CUT_PARTS[p.tool_name ?? ''];
    const response = p.tool_response;
    if (!parts || !isRecord(response)) return null;
    if (typeof p.tool_use_id === 'string' && p.tool_use_id.startsWith(INNER_CALL_PREFIX)) return null;
    if (p.tool_name === 'Bash' && response.isImage === true) return null;
    const saved = isRecord(p.saved_output) ? p.saved_output : {};
    const long = parts.filter((k) => { const v = getPart(response, k); return typeof v === 'string' && (v.length > OUTPUT_PART_CAP_CHARS || isRecord(saved[k])); });
    // An exempt call returns null, so the model gets Claude Code's own whole output; the shim cut only the frame's copy.
    if (!long.length || exemptFromCut(p)) return null;
    // opts.dir is a folder the worker's jail binds (its hive-scratch dir); the session scratchpad sits in the jail's tmpfs /tmp and its spills cannot be opened (card 1147).
    const dir = opts.dir ?? (p.scratchpad_dir ? join(p.scratchpad_dir, TOOL_OUTPUT_DIR) : (opts.fallbackDir ?? join(tmpdir(), TOOL_OUTPUT_DIR)));
    mkdirSync(dir, { recursive: true });
    // Only the fallback dir needs this: a session scratchpad is cleared with its session.
    if (opts.dir || !p.scratchpad_dir) pruneOldOutputs(dir);
    const id = safeName(p.tool_use_id ?? `${Date.now()}-${process.pid}`);
    let out: Record<string, unknown> = { ...response };
    for (const k of long) {
      const file = join(dir, `${id}-${k.replace(/\./g, '-')}.txt`);
      const s = saved[k];
      const cutText = getPart(response, k) as string;
      // A shim-cut part is head + tail with no marker; its whole text is already on disk.
      if (isRecord(s) && isShimSave(s.file)) {
        // A save that cannot move stays where it is (still the whole output) and is named in place.
        const moved = adoptShimSave(s.file, file);
        const whole = moved ? file : s.file;
        adopted.add(k);
        if (typeof s.chars === 'number' && cutText.length === EXCERPT_HEAD_CHARS + EXCERPT_TAIL_CHARS) {
          out = setPart(out, k, markShimCut(cutText, s.chars, s.lines ?? 1, whole));
        } else {
          let text = cutText;
          try { text = readFileSync(whole, 'utf8'); } catch { /* keep the cut text */ }
          out = setPart(out, k, text.length > OUTPUT_PART_CAP_CHARS ? excerpt(text, whole) : text);
        }
        continue;
      }
      writeFileSync(file, cutText, 'utf8');
      out = setPart(out, k, excerpt(cutText, file));
    }
    return out;
  }
}

/** Longest edge (px) of the preview a worker's first Read of a large image gets. */
export const IMAGE_PREVIEW_MAX_EDGE = 1024;
/** Subfolder of the session scratchpad holding previews. */
export const IMAGE_PREVIEW_DIR = 'camp-image-previews';
/** Bytes read to find a JPEG frame header; SOF follows the EXIF/ICC blocks. */
const IMAGE_HEADER_BYTES = 256 * 1024;
/** (session, path) pairs remembered; the oldest go first past this. */
const MAX_PREVIEWED = 4096;
const PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg']);
/** The one permission mode in which Claude Code reads a path outside the session's folders without asking. */
const READS_ANYWHERE_MODE = 'bypassPermissions';
/** JPEG markers that stand alone, with no length field after them: TEM, RST0-RST7, SOI. */
const JPEG_TEM = 0x01;
const JPEG_RST0 = 0xd0;
const JPEG_SOI = 0xd8;
/** End of image: no frame header follows. */
const JPEG_EOI = 0xd9;
/** A fill byte; markers may be padded with any number of them. */
const JPEG_FILL = 0xff;

/** Pixel size from a PNG IHDR or a JPEG SOFn header, or null. */
export function imageSize(file: string): { width: number; height: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(IMAGE_HEADER_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const b = buf.subarray(0, n);
    if (n >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (n >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < n) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1];
        if (marker === JPEG_FILL) { i++; continue; }
        if (marker === JPEG_EOI) return null;
        if (marker === JPEG_TEM || (marker >= JPEG_RST0 && marker <= JPEG_SOI)) { i += 2; continue; }
        const len = b.readUInt16BE(i + 2);
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* already closed */ }
  }
}

/**
 * A Read of a spill file (a path under TOOL_OUTPUT_DIR) whose limit is absent, not a number or above
 * SPILL_READ_LIMIT_LINES gets that limit (an offset is kept), so reading the file back does not undo the output cap.
 */
export function capSpillRead(p: ToolHookPayload): { updatedInput: Record<string, unknown>; additionalContext: string } | null {
  try {
    if (p.tool_name !== 'Read' || !isRecord(p.tool_input)) return null;
    const src = p.tool_input.file_path;
    if (typeof src !== 'string' || !src.split(/[\\/]/).includes(TOOL_OUTPUT_DIR)) return null;
    const limit = Number(p.tool_input.limit ?? NaN);
    if (limit <= SPILL_READ_LIMIT_LINES && limit >= 1) return null;
    const from = p.tool_input.offset === undefined ? 'the first' : 'at most the next';
    return {
      updatedInput: { ...p.tool_input, limit: SPILL_READ_LIMIT_LINES },
      additionalContext: `Camp read ${from} ${SPILL_READ_LIMIT_LINES} lines of this saved tool output. Read it again with offset and a limit of ${SPILL_READ_LIMIT_LINES} or less to page further, or grep it.`
    };
  } catch {
    return null;
  }
}

/** Writes a copy of src scaled so its longest edge is maxEdge to out; true when written. */
export type ImageResize = (src: string, maxEdge: number, out: string) => boolean;

export class ImagePreviews {
  private readonly seen = new Set<string>();
  constructor(private readonly deps: { resize: ImageResize }) {}

  /** The Read rewrite for a large image's first Read in a session, else null. */
  decide(p: ToolHookPayload): { updatedInput: Record<string, unknown>; additionalContext: string } | null {
    try {
      if (p.tool_name !== 'Read' || !isRecord(p.tool_input)) return null;
      const src = p.tool_input.file_path;
      if (typeof src !== 'string' || !PREVIEW_EXTS.has(extname(src).toLowerCase())) return null;
      const size = imageSize(src);
      if (!size || Math.max(size.width, size.height) <= IMAGE_PREVIEW_MAX_EDGE) return null;
      const key = `${p.session_id ?? ''}\0${src}`;
      if (this.seen.has(key)) return null;
      // No permissionDecision goes back, so Claude Code checks the preview path itself: the
      // session's scratchpad reads without asking, a tmp path only in bypassPermissions.
      const base = p.scratchpad_dir ?? (p.permission_mode === READS_ANYWHERE_MODE ? join(tmpdir(), 'camp') : null);
      if (!base) return null;
      const dir = join(base, IMAGE_PREVIEW_DIR);
      const tag = createHash('sha1').update(src).digest('hex').slice(0, 8);
      const out = join(dir, `${basename(src, extname(src))}-${tag}-${IMAGE_PREVIEW_MAX_EDGE}.png`);
      if (!this.deps.resize(src, IMAGE_PREVIEW_MAX_EDGE, out)) return null;
      this.seen.add(key);
      if (this.seen.size > MAX_PREVIEWED) this.seen.delete(this.seen.values().next().value as string);
      return {
        updatedInput: { ...p.tool_input, file_path: out },
        additionalContext: `Camp showed a preview of ${src} (${size.width}x${size.height}) scaled to ${IMAGE_PREVIEW_MAX_EDGE}px on its longest edge. Read the same path again for the full-size original.`
      };
    } catch {
      return null;
    }
  }
}

interface NativeImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(o: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): NativeImageLike;
  toPNG(): Buffer;
}

/** The production resizer over Electron's nativeImage (passed in so tests need no Electron). */
export function nativeImageResizer(nativeImage: { createFromPath(p: string): NativeImageLike }): ImageResize {
  return (src, maxEdge, out) => {
    try {
      const img = nativeImage.createFromPath(src);
      if (img.isEmpty()) return false;
      const { width, height } = img.getSize();
      const scaled = width >= height ? img.resize({ width: maxEdge, quality: 'good' }) : img.resize({ height: maxEdge, quality: 'good' });
      mkdirSync(join(out, '..'), { recursive: true });
      writeFileSync(out, scaled.toPNG());
      return true;
    } catch {
      return false;
    }
  };
}
