import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import type { AgentModelEntry } from '@shared/modelEntry';
import { entryLabel } from '@shared/modelBalance';
import { tierEntryText } from './ModelTiersEditor';

/** The pin line of a pin row. A pick queued for a busy agent replaces the stored pin; it is read from main so it
 *  shows again after the panel reopens. `clear` draws while there is a stored pin or a queued pick to drop, and
 *  `children` gets the picker's placeholder. */
export function WithQueuedPin({ agentId, name, pin, stored, clear, children }: {
  agentId: string; name: string; pin: AgentModelEntry | undefined; stored: ReactNode;
  clear: (title: string) => ReactNode; children: (placeholder: string) => ReactNode;
}) {
  const [entry, setEntry] = useState<AgentModelEntry | null>(null);
  useEffect(() => {
    let live = true;
    setEntry(null);
    const read = () => { void window.cth.queuedPick?.(agentId).then((e) => { if (live) setEntry(e ?? null); }).catch(() => {}); };
    const off = window.cth.onQueuedPickChanged?.((id) => { if (id === agentId) read(); });
    read();
    return () => { live = false; off?.(); };
  }, [agentId]);
  const queued: ReactElement | null = entry && (
    <span style={{ fontSize: 12, color: 'var(--cth-ink-900)', minWidth: 0, overflowWrap: 'anywhere' }} data-testid="queued-pin">
      {tierEntryText(entry)}, switching when {name} is idle
    </span>
  );
  return (
    <>
      {queued ?? stored}
      {(queued || pin) && clear(pin ? `Clear the pin on ${entryLabel(pin)}` : 'Cancel the queued pick')}
      {children(queued || pin ? 'pin another…' : 'none: pin a model…')}
    </>
  );
}
