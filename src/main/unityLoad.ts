/** How busy the machine is, for the unity-run rows: an overloaded machine must be told from a broken request. */
import { readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';

export interface MachineLoad { load1: number; cpus: number; cpuPressure: number | null; ioPressure: number | null }

/** The "some avg10" figure of a /proc/pressure file, or null. */
export function parsePressureAvg10(text: string): number | null {
  const m = /^some\s+avg10=([\d.]+)/m.exec(text);
  return m ? Number(m[1]) : null;
}

export function readMachineLoad(read: (path: string) => string = (p) => readFileSync(p, 'utf8')): MachineLoad {
  const pressure = (name: string): number | null => {
    try { return parsePressureAvg10(read(`/proc/pressure/${name}`)); } catch { return null; }
  };
  return { load1: Math.round(loadavg()[0] * 100) / 100, cpus: cpus().length, cpuPressure: pressure('cpu'), ioPressure: pressure('io') };
}
