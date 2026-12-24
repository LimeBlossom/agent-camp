import * as nodeFs from 'node:fs';

/** The disk and signal boundary of the broker: every fs read/write and liveness probe goes through here. Real by default; tests swap in an in-memory fake with setBrokerOs. */
export type BrokerDisk = Pick<typeof nodeFs, 'copyFileSync' | 'existsSync' | 'mkdirSync' | 'readFileSync' | 'readdirSync' | 'readlinkSync' | 'realpathSync' | 'renameSync' | 'statSync' | 'lstatSync' | 'writeFileSync' | 'unlinkSync' | 'openSync' | 'closeSync' | 'accessSync' | 'readSync'>;
export interface BrokerOs { fs: BrokerDisk; kill: (pid: number, sig: NodeJS.Signals | number) => void }
const realBrokerOs: BrokerOs = { fs: nodeFs, kill: (pid, sig) => { process.kill(pid, sig); } };
export let os_: BrokerOs = realBrokerOs;
export let disk: BrokerDisk = realBrokerOs.fs;
/** Swaps the broker's disk and kill boundary; no argument restores the real one. */
export function setBrokerOs(next?: Partial<BrokerOs>): void { os_ = { ...realBrokerOs, ...next }; disk = os_.fs; }

/** True while any process of the group is alive (EPERM still means it exists). */
export function groupAlive(pgid: number): boolean {
  try { os_.kill(-pgid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
