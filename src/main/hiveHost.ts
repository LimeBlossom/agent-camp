// Hive host entry (card task-20261213-hive-utility-process): Electron main forks this file as a utilityProcess
// (CAMP_HIVE_HOST=1) and the whole hive backend (HiveManager, its timers, HookServer, brokers) runs here, so a
// blocking hive timer never freezes window and input handling in main. Nothing that imports electronBridge may load
// before setHostContext: the bridge picks its Electron shims at module load. Hence the dynamic import below.
import './campTmpRoot';
import { createStartCheck } from './startCheck';
import { createHostRuntime, type HostPort, type HostRuntime } from './hostRuntime';
import { createHostDesktopSeam } from './hostDesktopSeam';
import { setHostContext, syncWindows, rpc, rpcReply, appEvent, setHostExitHook, type HostInit } from './hostElectron';

type Parent = { postMessage(m: unknown): void; on(ev: 'message', cb: (e: { data: unknown }) => void): void };
const parentPort = (process as unknown as { parentPort?: Parent }).parentPort;
const port: HostPort = parentPort
  ? { postMessage: (m) => parentPort.postMessage(m), onMessage: (cb) => parentPort.on('message', (e) => cb(e.data)) }
  // child_process.fork (node tests and diagnostics).
  : { postMessage: (m) => process.send?.(m as never), onMessage: (cb) => { process.on('message', cb); } };

let booted = false;
const desktopSeam = createHostDesktopSeam((agentId, text) => rpc('desktop', 'enqueue', [agentId, text]));
let onStall: (row: unknown) => void = () => { /* before boot: main keeps its own rows */ };
let app: { emit(ev: string, ...a: unknown[]): unknown } | null = null;

const rt: HostRuntime = createHostRuntime(port, {
  onInit: (m) => {
    if (booted) return;
    booted = true;
    const init = m as unknown as HostInit;
    setHostContext({ rt, init });
    syncWindows(init.windows ?? []);
    desktopSeam.seed(init.desktopState);
    import('./hiveInstall')
      .then(async (mod) => {
        desktopSeam.attach(await import('./desktop'));
        app = (await import('./electronBridge')).app as never;
        onStall = mod.installHiveHost(rt).onStall;
        rt.ready();
      })
      .catch((e: unknown) => {
        console.error('[hive-host] boot failed', e);
        port.postMessage({ t: 'init-error', error: e instanceof Error ? e.stack ?? e.message : String(e) });
      });
  },
  onRpcReply: (m) => rpcReply(m),
  onAppEvent: (m) => appEvent(m.name, m.args ?? []),
  onDesktopState: (state) => desktopSeam.seed(state),
  onStall: (row) => onStall(row),
  onShutdown: () => new Promise<void>((resolve) => {
    // Main is quitting: run the host's will-quit (flush hive writes, analytics, Unity displays). Its closing
    // app.exit()/app.quit() ends the shutdown here instead of going back to main.
    let done = false;
    const finish = (): boolean => { if (!done) { done = true; resolve(); } return true; };
    setHostExitHook(finish);
    try { app?.emit('will-quit', { preventDefault() { /* main owns the quit */ } }); } catch (e) { console.error('[hive-host] will-quit', e); }
    setTimeout(finish, 3000).unref?.();
  }).then(() => { setTimeout(() => process.exit(0), 50); }),
});

const startCheck = createStartCheck();
process.on('uncaughtException', (e) => { console.error('[hive-host] uncaught', e); startCheck.fail(e); });
process.on('unhandledRejection', (e) => { console.error('[hive-host] unhandled rejection', e); startCheck.fail(e); });
