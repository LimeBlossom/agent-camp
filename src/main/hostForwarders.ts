/**
 * Main-side half of the hive host bridge (card task-20261213-hive-utility-process).
 * One ipcMain forwarder per HOST_CHANNEL (renderer channel names and payloads unchanged), one listener per
 * HOST_EVENT_CHANNEL, and a router for what the host sends back: renderer updates ({t:'send'}) and RPCs to
 * window-only Electron APIs ({t:'rpc'}). Pure wiring over injected deps so it is unit tested without Electron.
 */
import { HOST_CHANNELS, HOST_EVENT_CHANNELS } from '../shared/hostChannels';
import type { HostHandle, HostMessage, HostSender, HostSupervisor } from './hostSupervisor';

type AnyFn = (evt: unknown, ...args: unknown[]) => unknown;
export interface ForwarderIpc { handle(ch: string, fn: AnyFn): void; on(ch: string, fn: AnyFn): unknown }

export interface ForwarderDeps {
  ipcMain: ForwarderIpc;
  sup: Pick<HostSupervisor, 'invoke' | 'send' | 'post'>;
  /** The plain sender data the host's handlers see as evt.sender ({id, isDesktop}). */
  senderOf(evt: unknown): HostSender;
  /** Deliver a host update to one webContents id, or to the live primary when to is 0/absent. */
  deliver(to: number | undefined, ch: string, args: unknown[]): void;
  /** Run a window-only Electron call for the host (dialog, shell, clipboard, Notification, ...). */
  rpc(api: string, fn: string, args: unknown[], winId?: number): unknown;
}

export function installHostForwarders(d: ForwarderDeps): { invoke: number; events: number } {
  const events = new Set<string>(HOST_EVENT_CHANNELS);
  let invoke = 0;
  for (const ch of HOST_CHANNELS) {
    if (events.has(ch)) continue;
    d.ipcMain.handle(ch, (evt, ...args) => d.sup.invoke(ch, args, d.senderOf(evt)));
    invoke++;
  }
  for (const ch of events) d.ipcMain.on(ch, (evt, ...args) => { d.sup.send(ch, args, d.senderOf(evt)); });
  return { invoke, events: events.size };
}

/** The supervisor's onOther: host->main messages that are not lifecycle. */
export function hostMessageRouter(d: Pick<ForwarderDeps, 'deliver' | 'rpc'>): (m: HostMessage, h: HostHandle) => void {
  return (m, h) => {
    const msg = m as Record<string, unknown>;
    if (msg.t === 'send') {
      try { d.deliver(msg.to as number | undefined, String(msg.ch), (msg.args as unknown[]) ?? []); } catch { /* window gone */ }
      return;
    }
    if (msg.t !== 'rpc') return;
    const id = Number(msg.id) || 0;
    const reply = (r: { ok: boolean; value?: unknown; error?: string }) => { if (id) h.postMessage({ t: 'rpc-reply', id, ...r }); };
    Promise.resolve()
      .then(() => d.rpc(String(msg.api), String(msg.fn), (msg.args as unknown[]) ?? [], msg.winId as number | undefined))
      .then((value) => reply({ ok: true, value }), (e: unknown) => reply({ ok: false, error: e instanceof Error ? e.message : String(e) }));
  };
}
