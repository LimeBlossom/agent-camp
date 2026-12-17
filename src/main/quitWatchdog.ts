/** Card 850: a quit that never reaches will-quit (a hung teardown step, a child that ignores TERM and KILL) must still
 *  end the process. Armed once when teardown starts; fires exit after the bound, also when the quit throws. Card 857:
 *  only the external-restart release, which keeps Camp live after its own failed quit, disarms it. */
export const QUIT_HARD_EXIT_MS = 12_000;

type Timer = { unref?: () => void };

export interface QuitWatchdogDeps {
  exit: (code: number) => void;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  ms?: number;
}

export interface QuitWatchdog {
  arm(): boolean;
  armed(): boolean;
  disarm(): boolean;
}

export function createQuitWatchdog(deps: QuitWatchdogDeps): QuitWatchdog {
  let timer: Timer | null = null;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  return {
    arm() {
      if (timer) return false;
      timer = setTimer(() => deps.exit(0), deps.ms ?? QUIT_HARD_EXIT_MS);
      timer.unref?.();
      return true;
    },
    armed() {
      return timer !== null;
    },
    disarm() {
      if (!timer) return false;
      clearTimer(timer);
      timer = null;
      return true;
    }
  };
}

/** teardownAndQuit: mark quitting, arm the watchdog, quit. A quit that throws leaves the watchdog armed, so the
 *  process still exits after the bound (card 850). */
export function createTeardownAndQuit<V>(deps: { setQuitting: (q: boolean) => void; watchdog: QuitWatchdog; quit: (via: V) => void }): (via: V) => void {
  return (via) => {
    deps.setQuitting(true);
    deps.watchdog.arm();
    deps.quit(via);
  };
}
