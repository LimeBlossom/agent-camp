// Electron's app.relaunch gives its helper PR_SET_NO_NEW_PRIVS, which an
// AppImage cannot mount under (setuid fusermount), so an AppImage goes through
// the FUSE-aware launcher. The only app.relaunch call in src/ lives here.
export interface RelaunchCampOptions {
  appImage: string | undefined;
  args: string[];
  pid: number;
  app: { relaunch(): void };
  launchAfterExit: (appImage: string, args: string[], pid: number) => Promise<void>;
}

/** The hive host's relaunchCamp reaches main's real app.relaunch through this, so the call stays in this file. */
export function relaunchElectron(app: { relaunch(options?: Electron.RelaunchOptions): void }, options?: Electron.RelaunchOptions): void {
  app.relaunch(options);
}

export function relaunchCamp(options: RelaunchCampOptions): void {
  if (!options.appImage) { options.app.relaunch(); return; }
  void options.launchAfterExit(options.appImage, options.args, options.pid)
    .catch((error) => console.error('[relaunch] AppImage launch failed:', error));
}
