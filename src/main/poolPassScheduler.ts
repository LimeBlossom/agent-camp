/** Wraps `run` so calls before it starts share one run. setImmediate, never a microtask: a run that writes the ledger
 *  schedules the next one, and a chain of microtasks would never let the event loop turn. */
export function oneRunPerTurn(run: () => void, failed: (error: unknown) => void): () => void {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      try { run(); } catch (error) { failed(error); }
    });
  };
}
