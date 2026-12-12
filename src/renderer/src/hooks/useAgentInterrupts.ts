import { useEffect, useState } from 'react';
import { INTERRUPT_TILE_MS, type InterruptTileInfo } from '@shared/agentInterruptView';

/** Interrupt notices from main, per agent, kept while the tile shows them. */
export function useAgentInterrupts(): { interrupts: Record<string, InterruptTileInfo>; now: number } {
  const [interrupts, setInterrupts] = useState<Record<string, InterruptTileInfo>>({});
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => window.cth.onAgentInterrupted?.((e) => {
    setInterrupts((prev) => ({ ...prev, [e.agentId]: e }));
    setNow(Date.now());
  }), []);
  // One timer to the next fade: the line shows a clock time, so nothing else needs a re-render.
  useEffect(() => {
    const fades = Object.values(interrupts).map((i) => i.at + INTERRUPT_TILE_MS).filter((t) => t >= now);
    if (!fades.length) return;
    const id = setTimeout(() => {
      const t = Date.now();
      setNow(t);
      setInterrupts((prev) => Object.fromEntries(Object.entries(prev).filter(([, i]) => t - i.at <= INTERRUPT_TILE_MS)));
    }, Math.min(...fades) - now + 1);
    return () => clearTimeout(id);
  }, [interrupts, now]);
  return { interrupts, now };
}
