import { useEffect } from 'react';
import { useStore } from '../store/store';

/** Mirrors the main-process gaming-mode flag into the store. Every renderer that draws the office calls this. */
export function useGamingMode(): void {
  useEffect(() => {
    const setGamingMode = useStore.getState().setGamingMode;
    void window.cth.getGamingMode?.().then(setGamingMode).catch(() => { /* preload unavailable */ });
    return window.cth.onGamingMode?.(setGamingMode);
  }, []);
}
