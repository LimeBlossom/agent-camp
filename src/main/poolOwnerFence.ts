/** The pool-owner fence (card 2197): stops an owner's live session once its doing pool card is re-queued,
 *  so the old session cannot race the next claimer. Deps are injected so it is testable without Electron. */
export interface PoolOwnerFenceDeps {
  isPaused: (id: string) => boolean;
  ptyForAgent: (id: string) => string | undefined;
  kill: (ptyId: string) => void;
  teardownDormant: (ptyId: string) => void;
}

export function makePoolOwnerFence(deps: PoolOwnerFenceDeps): { paused: (id: string) => boolean; fence: (id: string) => void } {
  return {
    paused: deps.isPaused,
    fence: (id) => {
      const ptyId = deps.ptyForAgent(id);
      if (!ptyId) return;
      try { deps.kill(ptyId); } catch { /* already gone */ }
      deps.teardownDormant(ptyId);
    }
  };
}
