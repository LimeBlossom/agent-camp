import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AgentCard } from './AgentCard';
import { readSessionCards } from './AgentCardLink';
import { PixelButton } from './PixelButton';
import { Icon } from './Icon';
import { useStore, type Agent } from '@/store/store';
import { inferAgentProvider, providerPreset, type HarnessConfig } from '@/store/config';
import { shortModelName, tileModelLine } from '@shared/modelLabel';
import { isModelWait } from '@shared/modelTiers';
import { sameModel } from '@shared/liveModel';
import { useRestoreTeam } from '@/hooks/useRestoreTeam';
import { useAgentInterrupts } from '@/hooks/useAgentInterrupts';
import { interruptTileLine } from '@shared/agentInterruptView';
import { clearAgentJobsFromTile } from '@shared/agentJobsView';
import { agentJobsTileApi, agentJobsTileStore } from '@/hooks/agentJobsTiles';
import { useSdkState } from '@/hooks/useSdkState';
import { usePoolIdle } from '@/hooks/usePoolIdle';
import { bossHeadless, sdkAgentView, sdkCardStatus, sdkContextOf, sdkRowFacts, sdkRowLine } from '../../../shared/sdkAgentView';
import { useRtl } from '@/i18n/useDirection';
import { cardTagsFor, isWorking, stoppedWhy, type CardTag } from '@shared/agentCurrentCard';

export interface AgentStripProps {
  /** Needed to rebuild a spawn command when a restorable agent predates the
   *  persisted `command` field. Optional so the strip renders without config. */
  config?: HarnessConfig | null;
}

export function AgentStrip({ config }: AgentStripProps) {
  const { interrupts, now: interruptNow } = useAgentInterrupts();
  const { t } = useTranslation();
  const rtl = useRtl();
  const [usage7d, setUsage7d] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    const pull = () => { void window.cth.agentUsage7d().then((u) => { if (alive) setUsage7d(u); }).catch(() => {}); };
    pull();
    const timer = setInterval(pull, 60_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const sdkState = useSdkState();
  const poolIdle = usePoolIdle();
  // A headless SDK wake's badge: SDK, stalled, or working (none for an agent that is not an SDK worker).
  const sdkBadgeLabel = (sdk: ReturnType<typeof sdkAgentView>): string | undefined =>
    !sdk.isSdk || sdk.status !== 'working' ? undefined : sdk.stalled ? t('sdkAgent.stalled') : t('sdkAgent.working');
  // The strip card's row is too narrow for those long labels beside a name: it shows "SDK" and keeps the full state in the tooltip.
  const sdkShortBadge = (label: string | undefined): string | undefined => (label ? t('sdkAgent.badge') : undefined);
  /** The hover title shared by live and dormant cards: provider, model, 7-day usage. */
  const agentTitle = (a: Agent): string =>
    `${providerPreset(inferAgentProvider(a.command, a.provider)).label} · ${a.liveModel ?? a.model ?? 'default model'}${a.liveModel && a.model && !sameModel(a.liveModel, a.model) ? ` (launched as ${a.model})` : ''}${usage7d[a.id] ? `\n7d: ${usage7d[a.id]}` : ''}`;
  const agents = useStore(s => s.agents);
  const restorableAgents = useStore(s => s.restorableAgents);
  // A worker's reason names who it is about, so it cannot read as a fact about the cards.
  const headlineCause = (): string => {
    const { cause, who } = poolIdle.headline!;
    if (!who.length) return cause;
    const only = who.length === 1 ? [...agents, ...restorableAgents].find((a) => a.id === who[0])?.name : undefined;
    return `${only ?? t('poolIdle.workers', { count: who.length })}: ${cause}`;
  };
  const selectedId = useStore(s => s.selectedId);
  const select = useStore(s => s.select);
  const setAddAgentOpen = useStore(s => s.setAddAgentOpen);
  const openTaskDetail = useStore(s => s.openTaskDetail);
  const reorderAgents = useStore(s => s.reorderAgents);
  const renameAgent = useStore(s => s.renameAgent);
  const setAgentNote = useStore(s => s.setAgentNote);
  // Shared with the fullscreen roster so both show one restore in progress.
  const { restoring, restoreTeam } = useRestoreTeam(config);
  // ONE restore control (bottom-right): a button whose dropdown OPENS UPWARD and
  // lists last session's agents with per-agent dismiss. The menu is position:
  // fixed (anchored off the button's rect) because the strip scrolls with
  // overflow hidden — an absolute child would be clipped.
  const [restoreMenuOpen, setRestoreMenuOpen] = useState(false);
  const [restoreMenuPos, setRestoreMenuPos] = useState<{ right: number; bottom: number } | null>(null);
  const restoreBtnRef = useRef<HTMLSpanElement>(null);
  const restoreBusy = restoring;
  useEffect(() => {
    if (restorableAgents.length === 0 || restoreBusy) setRestoreMenuOpen(false);
  }, [restorableAgents.length, restoreBusy]);
  const toggleRestoreMenu = (anchor: HTMLElement | null) => {
    if (restoreMenuOpen) { setRestoreMenuOpen(false); return; }
    const rect = anchor?.getBoundingClientRect();
    if (!rect) return;
    setRestoreMenuPos({
      right: Math.max(8, window.innerWidth - rect.right),
      bottom: Math.max(8, window.innerHeight - rect.top + 6)
    });
    setRestoreMenuOpen(true);
  };
  // Drag-to-reorder the roster: dragId = the card being dragged, overId = the card
  // currently hovered as a drop target (drives the insertion-line cue).
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  // Note editing is EXPLICIT (✎ toggles the editor) — nothing appears on hover.
  // The editor is a fixed popover ABOVE the card (anchored off its rect): the
  // strip clips overflow and the compact cards have no room for an inline box.
  const [noteEditId, setNoteEditId] = useState<string | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // Each worker's card tag (the card its live session was started on, else its first session card),
  // polled from hive/tasks.json and rendered as a sticky note on the avatar card (click -> task detail).
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const [tasks, setTasks] = useState<ReadonlyArray<Record<string, unknown>>>([]);
  const [sessionCards, setSessionCards] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const raw = await window.cth.hiveTasks() as { tasks?: unknown } | null;
        if (cancelled) return;
        setTasks(raw && Array.isArray(raw.tasks) ? raw.tasks as Array<Record<string, unknown>> : []);
        const cards = await readSessionCards();
        if (!cancelled) setSessionCards(cards);
      } catch { /* keep last good */ }
    };
    void poll();
    const iv = setInterval(() => { void poll(); }, 5000);
    return () => { cancelled = true; clearInterval(iv); };
  }, []);
  // Live and dormant (SDK) workers go through one pick; an SDK wake counts as working while its wake runs.
  const tagSubjects = [
    ...agents.map((a) => ({ id: a.id, status: a.status, sessionCardId: sessionCards[a.id] })),
    ...restorableAgents.filter((a) => !a.isGod && !a.isAssistant).map((a) => ({ id: a.id, status: sdkAgentView(a.id, sdkState).status, sessionCardId: sessionCards[a.id] }))
  ];
  const subjectsRef = useRef(tagSubjects);
  subjectsRef.current = tagSubjects;
  // Recomputed on a status change too, so a worker's tag appears the moment its turn starts.
  const workingKey = tagSubjects.map((a) => `${a.id}:${isWorking(a.status) ? 1 : 0}:${a.sessionCardId ?? ''}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- subjects via ref; only a working flip matters
  const tagByAgent = useMemo<Record<string, CardTag>>(() => cardTagsFor(tasks, subjectsRef.current), [tasks, workingKey]);

  /** The note editor popover for one card, live or dormant. */
  const renderNoteEditor = (a: Agent) => {
    if (noteEditId !== a.id || dragId) return null;
          
            const rect = cardRefs.current[a.id]?.getBoundingClientRect();
            if (!rect) return null;
            const width = 280;
            const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
            const bottom = Math.max(8, window.innerHeight - rect.top + 8);
            return (
              <>
                {/* click-away backdrop */}
                <div
                  onClick={() => setNoteEditId(null)}
                  style={{ position: 'fixed', inset: 0, zIndex: 349, background: 'transparent' }}
                />
                <div
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.stopPropagation()}
                  style={{
                    position: 'fixed', left, bottom, width, zIndex: 350,
                    padding: 10, boxSizing: 'border-box',
                    background: 'var(--cth-paper-100)',
                    boxShadow: 'inset 0 0 0 1px var(--cth-ink-300), 3px 3px 0 rgba(26,19,32,0.14)',
                    display: 'flex', flexDirection: 'column', gap: 6
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{
                      fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
                      color: 'var(--cth-ink-500)'
                    }}>{t('agentStrip.privateNote', { name: a.name.toUpperCase() })}</span>
                    <button
                      onClick={() => setNoteEditId(null)}
                      title={t('agentStrip.done')}
                      aria-label={t('agentStrip.closeNoteEditor')}
                      style={{
                        flexShrink: 0, width: 18, height: 18, padding: 0, lineHeight: 1,
                        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                        fontFamily: 'var(--cth-font-ui)', fontSize: 11,
                        color: 'var(--cth-ink-500)', background: 'transparent',
                        border: 'none', cursor: 'pointer'
                      }}
                    >✕</button>
                  </div>
                  {/* A textarea, not an input: the note is a bullet list (one
                      line per bullet) and the fullscreen roster renders every
                      line — an <input> would silently eat the newlines. */}
                  <textarea
                    dir={rtl ? 'auto' : undefined}
                    autoFocus
                    rows={3}
                    value={a.note ?? ''}
                    onChange={(e) => setAgentNote(a.id, e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Escape') setNoteEditId(null); }}
                    placeholder={t('agentStrip.notePlaceholder')}
                    aria-label={t('agentCard.noteAria', { name: a.name })}
                    style={{
                      width: '100%', padding: '6px 8px',
                      border: 'none', outline: 'none', resize: 'none', boxSizing: 'border-box',
                      background: 'var(--cth-cream-100)',
                      boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
                      fontFamily: 'var(--cth-font-mono)', fontSize: 12,
                      lineHeight: '18px', color: 'var(--cth-ink-900)'
                    }}
                  />
                  <span style={{ fontSize: 10, color: 'var(--cth-ink-500)' }}>
                    {t('agentStrip.oneLineOneBullet')}
                  </span>
                </div>
              </>
            );
  };

  return (
    <div style={{
      display: 'flex',
      gap: 12,
      padding: '14px 16px',
      overflowX: 'auto',
      overflowY: 'hidden',
      borderTop: '1px solid var(--cth-ink-300)',
      background: 'var(--cth-cream-200)',
      // Tall enough for the god card to stand proud of the row (it's taller and
      // rides a drop shadow) plus the hover-lift on every card, without clipping.
      height: 112,
      minHeight: 112,
      alignItems: 'center'
    }}>
      {/* Cards wait and none is being picked up: the one main cause, ahead of the workers. */}
      {poolIdle.headline && (
        <div
          data-idle-headline="1"
          role="status"
          title={`${poolIdle.headline.title}. ${headlineCause()}`}
          style={{
            flexShrink: 0, width: 300, height: 78, boxSizing: 'border-box', padding: '6px 8px', overflow: 'hidden',
            background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 2px var(--cth-coral)',
            fontSize: 11, lineHeight: '14px', color: 'var(--cth-ink-900)', overflowWrap: 'anywhere'
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 2 }}>{poolIdle.headline.title}</div>
          <div>{headlineCause()}</div>
        </div>
      )}
      {agents.map(a => {
        // One SDK view per card: the status, the badge and the row line all read it.
        const sdk = sdkAgentView(a.id, sdkState);
        const sdkLabel = bossHeadless(a.isGod, sdk) ? t('sdkAgent.bossHeadlessTitle') : sdkBadgeLabel(sdk);
        return (
        // Draggable wrapper: reorder the roster by dragging one card onto another.
        // Native HTML5 DnD (no dep). A plain click still selects — a drag only
        // starts on movement — so AgentCard's onClick is unaffected.
        <div
          key={a.id}
          ref={(el) => { cardRefs.current[a.id] = el; }}
          draggable
          onDragStart={(e) => { setDragId(a.id); e.dataTransfer.effectAllowed = 'move'; }}
          onDragOver={(e) => {
            if (!dragId || dragId === a.id) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (overId !== a.id) setOverId(a.id);
          }}
          onDragLeave={() => { if (overId === a.id) setOverId(null); }}
          onDrop={(e) => {
            e.preventDefault();
            if (dragId && dragId !== a.id) reorderAgents(dragId, a.id);
            setDragId(null);
            setOverId(null);
          }}
          onDragEnd={() => { setDragId(null); setOverId(null); }}
          title={agentTitle(a)}
          style={{
            position: 'relative',
            flexShrink: 0,
            cursor: 'grab',
            opacity: dragId === a.id ? 0.4 : 1,
            // Insertion-line cue on the hovered drop target.
            boxShadow: overId === a.id && dragId && dragId !== a.id
              ? 'inset 3px 0 0 0 var(--cth-ink-900)'
              : 'none',
            transition: 'opacity 120ms ease'
          }}
        >
          <AgentCard
            draggable
            name={a.name}
            character={a.character}
            accent={a.accent}
            status={sdkCardStatus(a.status, sdk)}
            idleLine={poolIdle.lineFor(a.id, sdkCardStatus(a.status, sdk))}
            badgeLabel={sdkShortBadge(sdkLabel)}
            badgeTitle={sdkLabel}
            ptyId={a.ptyId}
            project={a.project}
            description={a.description}
            toolsBlocked={a.toolsBlocked}
            halted={a.halted}
            onClearHalt={() => { void window.cth.controlUnhalt(a.id); }}
            jobs={a.jobs}
            jobKillNotice={a.jobKillNotice}
            jobClearError={a.jobClearError}
            onClearJobs={() => { void clearAgentJobsFromTile(agentJobsTileApi, agentJobsTileStore, a.id); }}
            action={a.action}
            progress={a.progress}
            contextTokens={a.contextTokens}
            contextLimit={a.contextLimit}
            loadContextRead={() => window.cth.agentContextRead(a.id)}
            selected={a.id === selectedId}
            isGod={a.isGod}
            onClick={() => select(a.id)}
            onRename={(name) => renameAgent(a.id, name)}
            doingCount={tagByAgent[a.id]?.ids.length ?? 0}
            cardName={tagByAgent[a.id]?.name}
            onTaskNoteClick={() => {
              const first = tagByAgent[a.id]?.ids[0];
              if (first) openTaskDetail(first);
            }}
            note={a.note}
            onEditNote={a.isGod ? undefined : () => setNoteEditId(a.id)}
            modelLabel={tileModelLine(a.ptyId, a.liveModel)}
            stoppedWhy={a.isGod ? undefined : stoppedWhy({ status: a.status, tasks, agentId: a.id }) ?? undefined}
            onStoppedFix={(action) => { void window.cth.stoppedAgentFix(a.id, action); }}
            interruptLine={interruptTileLine(interrupts[a.id], interruptNow)}
          />
          {/* The note itself lives INSIDE the card (its own row above the gauge).
              This is the transient EDITOR: a fixed popover ABOVE the card —
              the compact card has no room for an inline box, and the strip
              clips overflow. ✎ opens it; Esc / ✕ / click-away closes. */}
          {renderNoteEditor(a)}
        </div>
        );
      })}
      {/* Dormant agents: on the roster, not started, and not drawn on the floor, so
          this is where they show. A click selects one like any card; the side
          panel (DormantAgentPanel) is where it can be started by hand. */}
      {restorableAgents.filter((a) => !a.isGod && !a.isAssistant).map((a) => {
        // An Agent SDK worker has no PTY: a running wake shows as working, a cleared one as dormant, both badged SDK.
        const sdk = sdkAgentView(a.id, sdkState);
        const sdkCtx = sdk.isSdk ? sdkContextOf(a.id, sdkState) : null;
        const sdkLabel = !sdk.isSdk ? undefined : sdk.status === 'dormant' ? t('sdkAgent.idle') : sdk.stalled ? t('sdkAgent.stalled') : t('sdkAgent.working');
        return (
        <div
          key={`dormant-${a.id}`}
          ref={(el) => { cardRefs.current[a.id] = el; }}
          title={isModelWait(a.action) ? a.action : `${t('agentStrip.dormantCardTip', { name: a.name })}\n${agentTitle(a)}`}
          style={{ flexShrink: 0, opacity: restoreBusy ? 0.45 : sdk.status === 'working' ? 1 : 0.7 }}
        >
          <AgentCard
            name={a.name}
            character={a.character}
            accent={a.accent}
            status={sdk.status}
            idleLine={poolIdle.lineFor(a.id, sdk.status)}
            badgeLabel={sdkShortBadge(sdkLabel)}
            badgeTitle={sdkLabel}
            project={a.project}
            description={a.description}
            jobs={a.jobs}
            jobKillNotice={a.jobKillNotice}
            jobClearError={a.jobClearError}
            onClearJobs={() => { void clearAgentJobsFromTile(agentJobsTileApi, agentJobsTileStore, a.id); }}
            action={isModelWait(a.action) ? a.action : sdk.isSdk ? (sdkRowLine(sdkRowFacts(a.id, sdkState)) || t('sdkAgent.headlessTitle')) : t('agentStrip.dormantInfo')}
            progress={sdkCtx?.progress ?? 0}
            contextTokens={sdkCtx?.tokens}
            contextLimit={sdkCtx?.limit}
            selected={a.id === selectedId}
            onClick={() => select(a.id)}
            doingCount={tagByAgent[a.id]?.ids.length ?? 0}
            cardName={tagByAgent[a.id]?.name}
            onTaskNoteClick={() => {
              const first = tagByAgent[a.id]?.ids[0];
              if (first) openTaskDetail(first);
            }}
            note={a.note}
            onEditNote={() => setNoteEditId(a.id)}
            modelLabel={a.model ? shortModelName(a.model) : undefined}
            contextNa={sdk.isSdk && !sdkCtx}
          />
          {sdk.isSdk && sdk.status === 'working' && (
            <PixelButton variant="secondary" size="sm" onClick={() => { void window.cth.agentSdkStop(a.id); }}>
              <span className="cth-tip cth-tip-wrap" data-tip={t('sdkAgent.stopTip', { name: a.name })}>{t('sdkAgent.stop')}</span>
            </PixelButton>
          )}
          {renderNoteEditor(a)}
        </div>
        );
      })}
      <PixelButton
        variant="secondary"
        size="lg"
        style={{ alignSelf: 'center', flexShrink: 0 }}
        onClick={() => setAddAgentOpen(true)}
      >
        <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
          <Icon name="plus" /> {t('agentStrip.addAgent')}
        </span>
      </PixelButton>
      {/* ONE restore control, pinned to the strip's right edge. Busy (a restore or a
          dormant agent waking) collapses to a single disabled "restoring your
          team…"; otherwise the button opens an upward dropdown listing last
          session's agents (per-agent ✕ dismiss + restore all). No outcome note
          is rendered afterwards — the restored agents appearing IS the outcome. */}
      {(restorableAgents.length > 0 || restoreBusy) && (
        <span
          ref={restoreBtnRef}
          style={{ alignSelf: 'center', flexShrink: 0, marginLeft: 'auto' }}
          title={restoreBusy
            ? t('agentStrip.restoringTitle')
            : t('agentStrip.restoreTitle', { names: restorableAgents.map((a: Agent) => a.name).join(', ') })}
        >
          <PixelButton
            variant="primary"
            size="lg"
            disabled={restoreBusy}
            onClick={() => toggleRestoreMenu(restoreBtnRef.current)}
          >
            <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
              <Icon name="play" />
              {restoreBusy ? t('agentStrip.restoringTeam') : t('agentStrip.restoreTeam', { count: restorableAgents.length })}
            </span>
          </PixelButton>
        </span>
      )}
      {restoreMenuOpen && restoreMenuPos && restorableAgents.length > 0 && (
        <>
          {/* click-away backdrop */}
          <div
            onClick={() => setRestoreMenuOpen(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 349, background: 'transparent' }}
          />
          <div style={{
            position: 'fixed', right: restoreMenuPos.right, bottom: restoreMenuPos.bottom,
            zIndex: 350, minWidth: 240, maxHeight: '50vh', overflowY: 'auto',
            background: 'var(--cth-cream-50)',
            boxShadow: '0 0 0 2px var(--cth-ink-900), 3px 4px 0 0 rgba(26,19,32,0.22)',
            padding: 8, display: 'flex', flexDirection: 'column', gap: 6,
            fontFamily: 'var(--cth-font-ui)'
          }}>
            <span style={{
              fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
              color: 'var(--cth-ink-500)', textTransform: 'uppercase'
            }}>
              {t('agentStrip.previousSession')}
            </span>
            {/* Per-agent dismiss wires straight to removeRestorableAgent
                (filters + persistRestorable), so a dismissed agent never
                reappears after reload. */}
            {restorableAgents.map((a: Agent) => (
              <span
                key={a.id}
                title={t('agentStrip.restorable', { name: a.name })}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6,
                  height: 26, padding: '0 4px 0 8px',
                  fontSize: 12, color: 'var(--cth-ink-900)',
                  background: 'var(--cth-paper-100)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
                }}
              >
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {a.name}
                </span>
                <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap' }}>
                  {a.description ? a.description.slice(0, 24) : ''}
                </span>
                <button
                  onClick={() => useStore.getState().removeRestorableAgent(a.id)}
                  title={t('agentStrip.dismiss', { name: a.name })}
                  aria-label={t('agentStrip.dismissAria', { name: a.name })}
                  style={{
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    width: 18, height: 18, padding: 0, lineHeight: 1,
                    fontSize: 12, color: 'var(--cth-ink-500)',
                    background: 'transparent', border: 'none', cursor: 'pointer'
                  }}
                >✕</button>
              </span>
            ))}
            <PixelButton
              variant="primary"
              size="sm"
              onClick={() => { setRestoreMenuOpen(false); void restoreTeam(); }}
            >
              <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', whiteSpace: 'nowrap' }}>
                <Icon name="play" /> {t('agentStrip.restoreAll', { count: restorableAgents.length })}
              </span>
            </PixelButton>
          </div>
        </>
      )}
    </div>
  );
}
