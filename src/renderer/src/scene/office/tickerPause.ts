/** The floor is covered (fullscreen terminal, IDE), hidden, or paused for gaming mode:
 *  stop the Pixi ticker. */
export function isFloorPaused(s: {
  fullscreenAgentId: string | null | undefined;
  ideOpen: boolean;
  docHidden: boolean;
  gamingMode?: boolean;
}): boolean {
  return !!s.fullscreenAgentId || s.ideOpen || s.docHidden || !!s.gamingMode;
}

/** The Pixi floor scenes redraw at most this often: the display rate (60-144 fps) kept the GPU process busy with Camp idle (card 2281). */
export const FLOOR_MAX_FPS = 30;

/** A floor with no walker, no envelope in flight and no recent input only has desk cursors and breathing to draw (card 5563). */
export const FLOOR_IDLE_FPS = 10;
/** Input this recent counts as the user touching the floor. */
export const FLOOR_INPUT_GRACE_MS = 2000;

export function floorFpsFor(s: { walking: boolean; envelopes: number; sinceInputMs: number }): number {
  return s.walking || s.envelopes > 0 || s.sinceInputMs < FLOOR_INPUT_GRACE_MS ? FLOOR_MAX_FPS : FLOOR_IDLE_FPS;
}

export function setFloorFps(ticker: { maxFPS?: number }, fps: number): void {
  if (ticker.maxFPS !== fps) ticker.maxFPS = fps;
}

export function capFloorTicker(ticker: { maxFPS?: number }): void {
  ticker.maxFPS = FLOOR_MAX_FPS;
}

interface PausableTicker { start(): void; stop(): void; maxFPS?: number }

/** Owns the paused flag across scene rebuilds. The scene's ticker exists only after
 *  the async app.init(), so pause changes may arrive before, during or after it;
 *  whichever ticker is attached always ends up matching the latest flag and FPS cap. */
export function createTickerPauseGate() {
  let paused = false;
  let ticker: PausableTicker | null = null;
  const apply = () => { if (!ticker) return; if (paused) ticker.stop(); else ticker.start(); };
  return {
    setPaused(p: boolean): void { paused = p; apply(); },
    attach(t: PausableTicker): void { ticker = t; capFloorTicker(t); apply(); },
    detach(t: PausableTicker): void { if (ticker === t) ticker = null; },
  };
}
