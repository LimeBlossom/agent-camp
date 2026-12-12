/**
 * The Electron side of capture-page (pageCapture.ts): a hidden offscreen window on its own
 * in-memory session, which reports when the page's first /api/state request has completed.
 */

import { BrowserWindow, session } from 'electron';
import type { CaptureImage, CaptureWindow } from './pageCapture';

const STATE_URLS = ['*://*/api/state*'];
/** The phone page marks its current tab once render() has run with data (phonePage.ts). */
const RENDERED_JS = "!!document.querySelector('nav button.on')";
const RENDER_POLL_MS = 100;
const PAINT_WAIT_MS = 3_000;

/** False, never a throw, when the page is not there to ask (window destroyed, script rejected). */
async function renderedNow(win: BrowserWindow): Promise<boolean> {
  if (win.isDestroyed()) return false;
  try {
    return Boolean(await win.webContents.executeJavaScript(RENDERED_JS));
  } catch {
    return false;
  }
}

export function openCaptureWindow(opts: { width: number; height: number; partition: string }): CaptureWindow {
  // No "persist:" prefix: the session lives in memory and goes with the window.
  const ses = session.fromPartition(opts.partition, { cache: false });
  let loaded: () => void = () => {};
  const stateLoaded = new Promise<void>((resolve) => { loaded = resolve; });
  ses.webRequest.onCompleted({ urls: STATE_URLS }, (details) => { if (details.statusCode === 200) loaded(); });
  const win = new BrowserWindow({
    show: false,
    width: opts.width,
    height: opts.height,
    useContentSize: true,
    enableLargerThanScreen: true,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      offscreen: true,
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return {
    loadURL: (url) => win.loadURL(url),
    stateLoaded,
    capture: async (signal) => {
      // An offscreen window hands back its last painted frame: wait for the page's own render,
      // then ask for a fresh frame and take the capture once it has painted. Both waits stop when
      // the caller aborts (the capture timed out or ended) and never touch a destroyed window.
      const live = (): boolean => !signal?.aborted && !win.isDestroyed();
      while (live()) {
        if (await renderedNow(win)) break;
        await new Promise((r) => setTimeout(r, RENDER_POLL_MS));
      }
      if (!live()) throw new Error('the capture was cancelled or its window closed');
      const wc = win.webContents;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          wc.off('paint', done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, PAINT_WAIT_MS);
        wc.on('paint', done);
        signal?.addEventListener('abort', done);
        wc.invalidate();
      });
      if (!live()) throw new Error('the capture was cancelled or its window closed');
      return wc.capturePage() as Promise<CaptureImage>;
    },
    dispose: async () => {
      ses.webRequest.onCompleted(null);
      if (!win.isDestroyed()) win.destroy();
      await ses.clearStorageData();
    },
  };
}
