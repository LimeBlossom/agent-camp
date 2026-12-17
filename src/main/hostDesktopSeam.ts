// The two ends of the primary window's desktop state across the main/host process split (card task-20261216034839-915).
// Main owns the publish and the live publisher; the hive host (phone server) mirrors the slice and asks main to enqueue.

/** Main side: answer the host's 'desktop.enqueue' rpc; true only when the primary had a live publisher. */
export function desktopEnqueueRpc(enqueue: (agentId: string, text: string) => boolean | Promise<boolean>, args: unknown[]): Promise<boolean> {
  return Promise.resolve(enqueue(String(args[0]), String(args[1]))).then((ok) => ok === true);
}

/** Main side: seed a host (re)start with the last published slice. */
export function withDesktopState<T extends object>(init: T, state: unknown): T & { desktopState: unknown } {
  return { ...init, desktopState: state };
}

/** Main side: forward each accepted publish to the host. */
export function forwardDesktopPublishes(onPublish: (fn: (state: unknown) => void) => void, post: (m: { t: 'desktop-state'; state: unknown }) => void): void {
  onPublish((state) => post({ t: 'desktop-state', state }));
}

export interface HostDesktopModule {
  bindHostDesktop(enqueue: (agentId: string, text: string) => Promise<boolean>): void;
  setPublishedStateFromMain(state: unknown): void;
}

/** Host side: keeps the newest slice from init/forwards and applies it once the desktop module has loaded. */
export function createHostDesktopSeam(rpcEnqueue: (agentId: string, text: string) => Promise<unknown>) {
  let pending: unknown = null;
  let desktop: HostDesktopModule | null = null;
  return {
    seed(state: unknown): void { pending = state ?? null; desktop?.setPublishedStateFromMain(pending); },
    attach(d: HostDesktopModule): void {
      desktop = d;
      d.bindHostDesktop(async (agentId, text) => (await rpcEnqueue(agentId, text)) === true);
      d.setPublishedStateFromMain(pending);
    },
  };
}
