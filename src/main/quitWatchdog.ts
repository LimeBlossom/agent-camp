/** Card 850: a quit that never reaches will-quit (a hung teardown step, a child that ignores TERM and KILL) must still
 *  end the process. Armed once when teardown starts; fires exit after the bound. */
export const QUIT_HARD_EXIT_MS = 12_000;

export interface QuitWatchdogDeps {
  exit: (code: number) => void;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  ms?: number;
}

export function createQuitWatchdog(deps: QuitWatchdogDeps): { arm(): boolean } {
  let armed = false;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  return {
    arm() {
      if (armed) return false;
      armed = true;
      const timer = setTimer(() => deps.exit(0), deps.ms ?? QUIT_HARD_EXIT_MS);
      timer.unref?.();
      return true;
    }
  };
}
