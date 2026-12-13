import type { QueueHold } from '@shared/queueHold';

/** What a ui-screenshot capture child may drive; nothing else reaches the store. */
export interface UiShotHook {
  /** Queues one message for the agent, detaches its terminal and pins the drain's hold gate, so the composer shows that hold. */
  holdQueue: (agentId: string, text: string, hold: QueueHold) => void;
  /** Lifts the pin and restores the store's own hold setter, as when a working sample ends the turn gate. */
  releaseHold: (agentId: string) => void;
  /** Ids of the seated agents, so a capture can pick one. */
  agentIds: () => string[];
}

const UI_SHOT_UNPOOLED_PTY = 'ui-shot-unpooled-pty';

/** The slice of the store the hook drives. */
export interface UiShotStore {
  setState: (patch: { queueHolds?: Record<string, QueueHold>; setQueueHold?: (agentId: string, hold: QueueHold | undefined) => void }) => void;
  getState: () => {
    agents: { id: string }[];
    queueHolds: Record<string, QueueHold>;
    setQueueHold: (agentId: string, hold: QueueHold | undefined) => void;
    enqueueMessage: (agentId: string, text: string) => void;
    updateAgent: (id: string, patch: { ptyId?: string }) => void;
  };
}

/** Installs the capture hook on `win` only when the preload says this is a capture child. Returns whether it did. */
export function installUiShotHook(win: object, enabled: boolean, store: UiShotStore): boolean {
  if (!enabled) return false;
  const realSetter = store.getState().setQueueHold;
  (win as { __campUiShot?: UiShotHook }).__campUiShot = {
    holdQueue: (agentId, text, hold) => {
      const st = store.getState();
      // A headless capture's terminal has exited, and "terminal exited" outranks the hold hint.
      // An id the terminal pool does not know reads as no block, and the composer stays mounted.
      st.updateAgent(agentId, { ptyId: UI_SHOT_UNPOOLED_PTY });
      // The drain rewrites its hold on every pass; the pin must outlive it, so the setter goes inert too.
      store.setState({ queueHolds: { ...st.queueHolds, [agentId]: hold }, setQueueHold: () => {} });
      st.enqueueMessage(agentId, text);
    },
    releaseHold: (agentId) => {
      const { [agentId]: _pinned, ...rest } = store.getState().queueHolds;
      store.setState({ queueHolds: rest, setQueueHold: realSetter });
    },
    agentIds: () => store.getState().agents.map((a) => a.id)
  };
  return true;
}
