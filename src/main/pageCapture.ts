/**
 * capture-page (card 2340): Camp renders its own phone page offscreen and writes a PNG under the
 * hive. The page opens in a hidden window on a throwaway in-memory session, so its saved settings
 * (sort, filters, the stored token) live and die with that one capture and never touch the
 * phone Lime uses or Camp's own windows. The token goes in only as the URL fragment the page reads
 * on load; it is scrubbed from every error and never appears in the result, the log or the name.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFileName, captureQuery, pngSize, type CapturePageRequest } from '../shared/pageCapture';

/** How long the page may take to load and fetch its first state before the capture gives up. */
export const CAPTURE_LOAD_TIMEOUT_MS = 20_000;
/** Quiet time after the first state arrives, for the render and any images it starts. */
export const CAPTURE_SETTLE_MS = 600;
/** The capture's stages that may each take the full load timeout: the load, the first state, the render. */
export const CAPTURE_TIMED_STAGES = 3;
/** Slack past the summed stage budgets, so the tool gives up on its wait after the capture does. */
export const CAPTURE_WAIT_SLACK_MS = 1_000;
/** How long a capture_page call waits for its receipt: every timed stage at its budget, then the settle, plus slack. */
export const CAPTURE_WAIT_MS = CAPTURE_TIMED_STAGES * CAPTURE_LOAD_TIMEOUT_MS + CAPTURE_SETTLE_MS + CAPTURE_WAIT_SLACK_MS;
export const CAPTURE_DIR = 'captures';
export const CAPTURE_PARTITION_PREFIX = 'capture-';

export interface CaptureImage {
  getSize(): { width: number; height: number };
  resize(size: { width: number; height: number }): CaptureImage;
  toPNG(): Buffer;
}

export interface CaptureWindow {
  loadURL(url: string): Promise<void>;
  /** Resolves when the page's first /api/state answer has arrived. */
  stateLoaded: Promise<void>;
  /** Resolves with the frame once the page has rendered. Rejects, and stops polling, once `signal` aborts. */
  capture(signal?: AbortSignal): Promise<CaptureImage>;
  /** Closes the window and wipes its session's storage. */
  dispose(): Promise<void>;
}

export interface CaptureDeps {
  /** The phone server's base URL, or null when it is not running. */
  pageUrl(): string | null;
  token(): string;
  hiveRoot: string;
  /** Opens a hidden window of this content size on a non-persistent session partition. */
  openWindow(opts: { width: number; height: number; partition: string }): CaptureWindow;
  log?(line: string): void;
  now?(): Date;
  sleep?(ms: number): Promise<void>;
  loadTimeoutMs?: number;
  settleMs?: number;
}

export type CaptureResult =
  | { ok: true; path: string; width: number; height: number; bytes: number; view: string; route: string }
  | { ok: false; error: string };

let seq = 0;

function scrub(text: string, token: string): string {
  return token ? text.split(token).join('[token]') : text;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export async function capturePage(req: CapturePageRequest, deps: CaptureDeps): Promise<CaptureResult> {
  const token = deps.token();
  const log = (line: string): void => deps.log?.(scrub(line, token));
  const fail = (error: string): CaptureResult => {
    const clean = scrub(error, token);
    log(`[capture] failed: ${clean}`);
    return { ok: false, error: clean };
  };
  const base = deps.pageUrl();
  if (!base) return fail('the phone server is not running, so there is no page to capture');
  if (!token) return fail('Camp has no phone token yet');
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const partition = `${CAPTURE_PARTITION_PREFIX}${process.pid}-${++seq}`;
  const url = `${base.replace(/\/+$/, '')}/?${captureQuery(req)}#${token}`;
  let win: CaptureWindow | null = null;
  // Aborted when this capture ends, timed out or not, so a render still in flight stops polling.
  const cancel = new AbortController();
  try {
    win = deps.openWindow({ width: req.width, height: req.height, partition });
    const timeout = deps.loadTimeoutMs ?? CAPTURE_LOAD_TIMEOUT_MS;
    await withTimeout(win.loadURL(url), timeout, 'loading the page');
    await withTimeout(win.stateLoaded, timeout, 'the page fetching its state');
    await sleep(deps.settleMs ?? CAPTURE_SETTLE_MS);
    let image = await withTimeout(win.capture(cancel.signal), timeout, 'the page rendering');
    const got = image.getSize();
    if (got.width !== req.width || got.height !== req.height) image = image.resize({ width: req.width, height: req.height });
    const png = image.toPNG();
    const size = pngSize(png);
    if (!size || png.length === 0) return fail('the capture came back empty');
    if (size.width !== req.width || size.height !== req.height) {
      return fail(`the capture is ${size.width}x${size.height}, not the ${req.width}x${req.height} asked for`);
    }
    const dir = join(deps.hiveRoot, CAPTURE_DIR);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, captureFileName(req, deps.now?.() ?? new Date()));
    writeFileSync(path, png);
    log(`[capture] ${req.view} ${req.route} ${req.width}x${req.height} -> ${path}`);
    return { ok: true, path, width: size.width, height: size.height, bytes: png.length, view: req.view, route: req.route };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    cancel.abort();
    if (win) await win.dispose().catch(() => { /* the window is gone either way */ });
  }
}
