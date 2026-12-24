/** Unity runs live beside agents.slice, not in it: memory.high throttles every task under the cgroup that passed
 *  it, so one 11 GB WebGL build in agents.slice stalled every agent and the WWR merge gate (2026-12-21).
 *  No dash in the name: systemd would nest `agents-unity.slice` back under the shared limit. */
export const UNITY_SLICE = 'unity.slice';

export const UNITY_SLICE_DEFAULTS = { highGb: 12, maxGb: 14, swapGb: 4, weight: 25 } as const;

export interface UnitySliceLimits { highGb: number; maxGb: number; swapGb: number; weight: number }
export interface UnitySliceSettings { sliceHighGb?: unknown; sliceMaxGb?: unknown; sliceSwapGb?: unknown; sliceWeight?: unknown }

const number = (v: unknown, ok: (n: number) => boolean, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && ok(v) ? v : fallback;

/** A high at or above max, or either one unusable, gives both defaults: half a pair could invert them. */
export function unitySliceLimits(s: UnitySliceSettings = {}): UnitySliceLimits {
  const d = UNITY_SLICE_DEFAULTS;
  const high = number(s.sliceHighGb ?? d.highGb, (n) => n > 0, NaN);
  const max = number(s.sliceMaxGb ?? d.maxGb, (n) => n > 0, NaN);
  const paired = high < max;
  return {
    highGb: paired ? high : d.highGb,
    maxGb: paired ? max : d.maxGb,
    swapGb: number(s.sliceSwapGb, (n) => n >= 0, d.swapGb),
    weight: number(s.sliceWeight, (n) => Number.isInteger(n) && n >= 1 && n <= 10000, d.weight)
  };
}

export const systemdGb = (gb: number): string => (Number.isInteger(gb) ? `${gb}G` : `${Math.round(gb * 1024)}M`);

/** The budget all Unity runs share. */
export function unitySliceProperties(l: UnitySliceLimits): string[] {
  return [
    `MemoryHigh=${systemdGb(l.highGb)}`, `MemoryMax=${systemdGb(l.maxGb)}`, `MemorySwapMax=${systemdGb(l.swapGb)}`,
    `CPUWeight=${l.weight}`, `IOWeight=${l.weight}`
  ];
}
