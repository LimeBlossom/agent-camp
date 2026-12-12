/**
 * capture-page (card 2340): an agent asks Camp for a PNG of its own phone page, at phone or
 * desktop width. Camp renders it in-process (src/main/pageCapture.ts), so the token never leaves
 * Camp and no browser on Lime's screen is used. This module holds the request shape, which any
 * agent sends as an outbox act and the Boss sends through the camp tool capture_page.
 */

export const CAPTURE_PAGE_ACT = 'capture-page';

export const CAPTURE_VIEWS = ['phone', 'desktop'] as const;
export type CaptureView = typeof CAPTURE_VIEWS[number];

/** The size each view opens at when the request names none: a common phone, and a laptop screen. */
export const CAPTURE_VIEW_SIZE: Record<CaptureView, { width: number; height: number }> = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
};

/** Offscreen capture windows allowed open at once; extra capture-page acts wait their turn. */
export const CAPTURE_MAX_CONCURRENT = 2;
export const CAPTURE_MIN_SIDE = 200;
export const CAPTURE_MAX_SIDE = 4000;

/** The phone page's tabs (phonePage.ts reads ?tab=), with the names people call them by. */
export const CAPTURE_ROUTES = ['floor', 'ask', 'results', 'feedback', 'tasks', 'backlog'] as const;
export type CaptureRoute = typeof CAPTURE_ROUTES[number];
const ROUTE_ALIASES: Record<string, CaptureRoute> = { askme: 'ask', asks: 'ask', task: 'tasks', result: 'results' };

/** UI state the phone page reads from its URL (phonePage.ts urlParams), so a capture never writes a saved preference. */
export const CAPTURE_UI_KEYS = ['askSort', 'project', 'status', 'assignee', 'waiting', 'page'] as const;
export type CaptureUiKey = typeof CAPTURE_UI_KEYS[number];
const UI_VALUE_MAX = 80;

export interface CapturePageRequest {
  view: CaptureView;
  route: CaptureRoute;
  width: number;
  height: number;
  uiState: Partial<Record<CaptureUiKey, string>>;
}

export type CaptureCheck = { ok: true; request: CapturePageRequest } | { ok: false; error: string };

function routeOf(v: unknown): CaptureRoute | null {
  if (v === undefined || v === null || v === '') return 'floor';
  if (typeof v !== 'string') return null;
  const key = v.toLowerCase().replace(/[^a-z]/g, '');
  if ((CAPTURE_ROUTES as readonly string[]).includes(key)) return key as CaptureRoute;
  return ROUTE_ALIASES[key] ?? null;
}

function sideOf(v: unknown, fallback: number): number | null {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < CAPTURE_MIN_SIDE || v > CAPTURE_MAX_SIDE) return null;
  return v;
}

export function validateCapturePageRequest(body: unknown): CaptureCheck {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const view = b.view ?? 'phone';
  if (typeof view !== 'string' || !(CAPTURE_VIEWS as readonly string[]).includes(view)) {
    return { ok: false, error: `view must be one of ${CAPTURE_VIEWS.join(', ')}` };
  }
  const v = view as CaptureView;
  const route = routeOf(b.route);
  if (!route) return { ok: false, error: `route must be one of ${CAPTURE_ROUTES.join(', ')} (ASK ME is ask)` };
  const width = sideOf(b.width, CAPTURE_VIEW_SIZE[v].width);
  const height = sideOf(b.height, CAPTURE_VIEW_SIZE[v].height);
  if (width === null || height === null) {
    return { ok: false, error: `width and height must be whole numbers from ${CAPTURE_MIN_SIDE} to ${CAPTURE_MAX_SIDE}` };
  }
  const uiState: Partial<Record<CaptureUiKey, string>> = {};
  const raw = b.uiState;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'uiState must be an object' };
    for (const [k, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!(CAPTURE_UI_KEYS as readonly string[]).includes(k)) {
        return { ok: false, error: `uiState key ${k} is not one the page reads; use ${CAPTURE_UI_KEYS.join(', ')}` };
      }
      const s = typeof val === 'number' ? String(val) : val;
      if (typeof s !== 'string' || s.length > UI_VALUE_MAX) return { ok: false, error: `uiState.${k} must be a short string` };
      uiState[k as CaptureUiKey] = s;
    }
  }
  return { ok: true, request: { view: v, route, width, height, uiState } };
}

/** The page query for a request: the tab and UI state only. The token travels in-process, never here. */
export function captureQuery(req: CapturePageRequest): string {
  const q = new URLSearchParams({ tab: req.route });
  for (const k of CAPTURE_UI_KEYS) if (req.uiState[k] !== undefined) q.set(k, req.uiState[k] as string);
  return q.toString();
}

/** A PNG file name from the request and the time: view, route, size and UI state, never anything secret. */
export function captureFileName(req: CapturePageRequest, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  const ui = CAPTURE_UI_KEYS.filter((k) => req.uiState[k] !== undefined)
    .map((k) => `${k}-${String(req.uiState[k]).replace(/[^A-Za-z0-9]+/g, '_').slice(0, 24)}`);
  return [req.view, req.route, `${req.width}x${req.height}`, ...ui, stamp].join('_') + '.png';
}

/** Width and height from a PNG's IHDR chunk, or null when the bytes are not a PNG. */
export function pngSize(buf: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}
