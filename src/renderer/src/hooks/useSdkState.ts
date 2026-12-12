import { useEffect, useState } from 'react';
import type { SdkStateSnapshot } from '../../../shared/sdkAgentView';

/** Enrolled Agent SDK ids and running wakes, polled from main (a local IPC read; nothing paid). */
export function useSdkState(intervalMs = 3000): SdkStateSnapshot | null {
  const [snap, setSnap] = useState<SdkStateSnapshot | null>(null);
  useEffect(() => {
    let alive = true;
    const pull = () => { void window.cth.agentSdkState().then((s) => { if (alive) setSnap(s); }).catch(() => {}); };
    pull();
    const timer = setInterval(pull, intervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [intervalMs]);
  return snap;
}
