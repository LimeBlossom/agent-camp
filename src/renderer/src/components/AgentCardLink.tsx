import { useEffect, useState } from 'react';
import { currentCard, type CurrentCard } from '@shared/agentCurrentCard';

const CARD_POLL_MS = 5000;

/** The card this agent is on (same pick as the roster tiles), refreshed while the pane is open. */
export function useAgentCard(agentId: string, working: boolean): CurrentCard | null {
  const [card, setCard] = useState<CurrentCard | null>(null);
  // A new agent clears the link; a turn starting or ending only re-picks it, without a blink.
  useEffect(() => { setCard(null); }, [agentId]);
  useEffect(() => {
    let alive = true;
    const refresh = async (): Promise<void> => {
      try {
        const raw = await window.cth.hiveTasks() as { tasks?: unknown } | null;
        const tasks = Array.isArray(raw?.tasks) ? raw.tasks as Array<Record<string, unknown>> : [];
        const sessionCardId = (await window.cth.hiveSessionCards())?.[agentId];
        if (alive) setCard(currentCard(tasks, agentId, { working, sessionCardId }));
      } catch { /* keep last good */ }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, CARD_POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [agentId, working]);
  return card;
}

/** Header link to the agent's card; nothing when it has none. Long titles cut with an ellipsis. */
export function AgentCardLink({ card, onOpen }: { card: CurrentCard | null | undefined; onOpen: (id: string) => void }) {
  if (!card) return null;
  const label = card.nickname || card.title;
  return (
    <button
      type="button"
      onClick={() => onOpen(card.id)}
      title={`${card.id}: ${card.title}`}
      style={{
        flex: '0 1 auto', minWidth: 0, maxWidth: '100%', padding: 0, border: 'none',
        background: 'none', cursor: 'pointer', textAlign: 'left',
        fontSize: 12, color: 'var(--cth-ink-900)', textDecoration: 'underline',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      }}
    >
      {card.id}: {label}{card.more > 0 ? ` +${card.more}` : ''}{card.blocked ? ' (blocked, still running)' : ''}
    </button>
  );
}
