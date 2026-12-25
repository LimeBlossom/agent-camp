import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelPanel } from './PixelPanel';
import { PixelBadge } from './PixelBadge';
import { PixelButton } from './PixelButton';
import { SpritePortrait } from './SpritePortrait';
import { PtyTerminalView } from './PtyTerminalView';
import { MessageQueueComposer } from './MessageQueueComposer';
import { TasksKanban } from './TasksKanban';
import { AskMeTab, parse as parseTasks } from './AskMeTab';
import { ResultsTab } from './ResultsTab';
import { OpportunitiesTab } from './OpportunitiesTab';
import { unseenResultCount } from '@shared/resultsFeed';
import { BacklogTab } from './BacklogTab';
import { TriggersTab } from './triggers/TriggersTab';
import { TriggerHistoryTab } from './triggers/TriggerHistoryTab';
import { WorkersTab } from './WorkersTab';
import { SkillsTab } from './SkillsTab';
import { acquireTerminal, disposeTerminal, resetTerminal } from './terminalPool';
import { terminalInstanceKey } from './terminalRecovery';
import { Icon } from './Icon';
import { MemoryGraphPanel } from './MemoryGraphPanel';
import { useFleetTelemetry } from '@/hooks/useTelemetry';
import { COMMAND_GROUPS } from '@shared/claudeCommands';
import { roleForHiveSpawn } from '@shared/agentRole';
import { useStore, triggerHistoryVisible, type Agent } from '@/store/store';
import { entryExclusion, entryLabel } from '@shared/modelBalance';
import { parseModelTiers, resolveAgentWalk } from '@shared/modelTiers';
import { tierEntryText } from './ModelTiersEditor';
import { usePtyParser } from '@/hooks/usePtyParser';
import {
  buildSpawnCommand,
  decodeProviderModel,
  encodeProviderModel,
  inferAgentProvider,
  isClaudeProvider,
  modelProvidersForAgent,
  modelsForProvider,
  providerPreset,
  tokenizeCommand,
  AGENT_PROVIDER_PRESETS,
  type AgentProvider,
  type HarnessConfig
} from '@/store/config';
import { useRestoreTeam } from '@/hooks/useRestoreTeam';
import { useRetireAgent } from '@/hooks/useRetireAgent';
import { canReceiveInbox } from '@shared/agentProvider';
import { isComposingKey } from '@shared/imeGuard';
import { MAX_AUTO_COMPACT_AT, MIN_AUTO_COMPACT_AT } from '@shared/autoCompact';
import { agentModelLabel } from '@shared/modelLabel';
import type { AgentModelEntry } from '@shared/modelEntry';
import { useRtl } from '@/i18n/useDirection';
import { FeedbackPanel } from './FeedbackPanel';
import { WithQueuedPin } from './QueuedPin';
import { useLiveModelCatalog } from '@/hooks/useLiveModelCatalog';
import { useSdkState } from '@/hooks/useSdkState';
import { bossHeadless, sdkAgentView } from '../../../shared/sdkAgentView';

/** Michael's control surface. Shown instead of the plain terminal/files panel
 *  when the god agent is selected: terminal + queue, the floor roster (with
 *  per-agent model + dispatch + assistant access), a memory view, and a live
 *  activity feed / board / usage meter. */

// Both the AskMe (#human) tab and the Triggers tab live here. Triggers replaced
// the old Schedules tab: schedules are now one of four trigger types, and the
// whole surface lives in ./triggers (see src/shared/triggers.ts for the contract).
const FEEDBACK_BADGE_POLL_MS = 5000;

type CCTab = 'feedback' | 'terminal' | 'floor' | 'tasks' | 'human' | 'opportunities' | 'results' | 'backlog' | 'triggers' | 'trigger-history'
  | 'memory' | 'graph' | 'activity' | 'skills' | 'workers';

/** Fallback denominator for the per-agent token meter when no floor token budget
 *  is configured — so the bar reads as a budget estimate (filled + remaining)
 *  rather than being pinned to 100% for whichever agent burns the most tokens. */
const DEFAULT_TOKEN_CAP = 1_000_000;

/** A GitHub issue as returned by `window.cth.githubIssues` (labels/assignees flattened). */
interface GHIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  assignees: string[];
}

/** Canonical tab order. Not every entry is always shown — see `visibleTabs`. */
const TABS: { key: CCTab; labelKey: string; icon: Parameters<typeof Icon>[0]['name'] }[] = [
  { key: 'terminal', labelKey: 'commandCenter.tabs.terminal', icon: 'terminal' },
  { key: 'floor', labelKey: 'commandCenter.tabs.floor', icon: 'mcp' },
  { key: 'tasks', labelKey: 'commandCenter.tabs.tasks', icon: 'check' },
  { key: 'human', labelKey: 'commandCenter.tabs.human', icon: 'bell' },
  { key: 'opportunities', labelKey: 'commandCenter.tabs.opportunities', icon: 'clock' },
  { key: 'results', labelKey: 'commandCenter.tabs.results', icon: 'ledger' },
  { key: 'feedback', labelKey: 'commandCenter.tabs.feedback', icon: 'info' },
  { key: 'backlog', labelKey: 'commandCenter.tabs.backlog', icon: 'folder' },
  { key: 'triggers', labelKey: 'commandCenter.tabs.triggers', icon: 'clock' },
  { key: 'trigger-history', labelKey: 'commandCenter.tabs.history', icon: 'ledger' },
  { key: 'memory', labelKey: 'commandCenter.tabs.memory', icon: 'sparkle' },
  { key: 'graph', labelKey: 'commandCenter.tabs.graph', icon: 'web' },
  { key: 'activity', labelKey: 'commandCenter.tabs.activity', icon: 'bell' },
  { key: 'skills', labelKey: 'commandCenter.tabs.skills', icon: 'sparkle' },
  { key: 'workers', labelKey: 'commandCenter.tabs.workers', icon: 'gear' }
];

/** @param fullscreen this instance IS the fullscreen overlay, so it owns the pty
 *  and renders the real terminal. The docked instance renders the "open in
 *  fullscreen" placeholder instead — two live xterms on one pty fight over its
 *  cols/rows and corrupt the display. */
export function CommandCenterPanel({ agent, fullscreen = false }: { agent: Agent; fullscreen?: boolean }) {
  useLiveModelCatalog();
  const { t } = useTranslation();
  // The Boss while its headless SDK wake runs: no PTY, so the terminal and its input are off.
  const headlessBoss = bossHeadless(agent.isGod, sdkAgentView(agent.id, useSdkState()));
  const [tab, setTab] = useState<CCTab>('terminal');
  // The trigger-history ledger has nothing to say until an outside party can
  // reach us, so its tab appears only once an org key or a webhook exists. This
  // is the first config-gated tab in the panel: TABS stays the canonical order
  // and the gate is applied at render, so nothing else has to know about it.
  // The rule itself lives in the store (`triggerHistoryVisible`) beside the two
  // mirrors it reads — a second copy here would drift from Settings.
  const showHistory = useStore(triggerHistoryVisible);
  // Never leave the panel parked on a tab that has just been hidden.
  useEffect(() => {
    if (!showHistory && tab === 'trigger-history') setTab('terminal');
  }, [showHistory, tab]);
  // Unhandled game feedback, for the tab badge; the tab's own panel polls too.
  const [feedbackCount, setFeedbackCount] = useState(0);
  useEffect(() => {
    const poll = () => { void window.cth.feedbackList().then((l) => setFeedbackCount(l.length)).catch(() => setFeedbackCount(0)); };
    poll();
    const timer = window.setInterval(poll, FEEDBACK_BADGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, []);
  // Unseen results, for the Results tab badge. Opening the tab marks them seen.
  const [unseenResults, setUnseenResults] = useState(0);
  useEffect(() => {
    const poll = () => { void window.cth.hiveTasks().then((raw) => setUnseenResults(unseenResultCount(parseTasks(raw)))).catch(() => setUnseenResults(0)); };
    poll();
    const timer = window.setInterval(poll, FEEDBACK_BADGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [tab]);
  // Open opportunities at risk or late, for the tab badge.
  const [riskyOpportunities, setRiskyOpportunities] = useState(0);
  useEffect(() => {
    // An unreadable file keeps the last count: a badge that clears would read as nothing at risk.
    const poll = () => { void window.cth.hiveOpportunities().then((r) => { if (r.views) setRiskyOpportunities(r.views.filter((v) => v.phase === 'open' && v.risk !== 'onTrack').length); }).catch(() => undefined); };
    poll();
    const timer = window.setInterval(poll, FEEDBACK_BADGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, []);
  const visibleTabs = TABS.filter((t) => t.key !== 'trigger-history' || showHistory);

  // External tab requests (the office task board → 'tasks', the boss-room
  // calendar → 'triggers'). seq-keyed so clicking again re-opens the tab even
  // if it was already requested.
  const ccTabRequest = useStore((s) => s.ccTabRequest);
  useEffect(() => {
    if (!ccTabRequest) return;
    const key = ccTabRequest.tab as CCTab;
    if (!TABS.some((t) => t.key === key)) return;
    // Read the gate live rather than depending on it — as a dependency it would
    // re-fire a stale request the moment the tab appeared.
    if (key === 'trigger-history' && !triggerHistoryVisible(useStore.getState())) return;
    setTab(key);
  }, [ccTabRequest]);
  // A task-detail "assign" pre-fills the Floor dispatch box and jumps to it.
  // Seeded via the store one-shot (the detail overlay lives app-wide now);
  // { seq } makes every assign distinct so identical text re-seeds.
  const [dispatchSeed, setDispatchSeed] = useState<{ text: string; seq: number }>({ text: '', seq: 0 });
  const dispatchSeedRequest = useStore((s) => s.dispatchSeedRequest);
  useEffect(() => {
    if (!dispatchSeedRequest) return;
    setDispatchSeed({ text: dispatchSeedRequest.text, seq: dispatchSeedRequest.seq });
  }, [dispatchSeedRequest]);
  // Lifted so the memory-graph tab can jump to a specific agent's memory file.
  const [selectedMemoryAgent, setSelectedMemoryAgent] = useState<string | null>(null);
  const updateAgent = useStore((s) => s.updateAgent);
  const setFullscreen = useStore((s) => s.setFullscreen);
  const fullscreenAgentId = useStore((s) => s.fullscreenAgentId);
  const onPtyStream = usePtyParser(agent.id);
  // True only for the DOCKED panel while the overlay holds this agent.
  const isFullscreenedHere = fullscreenAgentId === agent.id && !fullscreen;
  // v0.3.4: ONE floor-wide auto-delivery switch, moved off the per-agent
  // control strips — toggling applies to every live agent, god included.
  // Seeded from the god's own control state (the floor is kept in sync by
  // this single control, so any agent's state reflects the floor's).
  const [floorDeliveryPaused, setFloorDeliveryPaused] = useState(false);
  useEffect(() => {
    let alive = true;
    window.cth.controlSnapshot(agent.id)
      .then((s) => { if (alive && s) setFloorDeliveryPaused(s.autoDeliveryPaused); })
      .catch(() => { /* none */ });
    return () => { alive = false; };
  }, [agent.id]);
  const toggleFloorDelivery = async () => {
    const next = !floorDeliveryPaused;
    setFloorDeliveryPaused(next);
    const all = useStore.getState().agents;
    await Promise.all(all.map((a) => window.cth.controlAutoDelivery(a.id, next).catch(() => null)));
  };

  const modelLabel = agentModelLabel(inferAgentProvider(agent.command, agent.provider), agent.liveModel ?? agent.model);

  return (
    <PixelPanel
      variant="default"
      noPadding
      style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: 0, overflow: 'hidden' }}
    >
      {/* Header */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '6px 8px', background: 'var(--cth-cream-100)',
        borderBottom: '1px solid var(--cth-ink-700)', flexShrink: 0
      }}>
        <div style={{
          width: 32, height: 32, background: `var(--cth-${agent.accent}-light)`,
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
          display: 'flex', alignItems: 'flex-end', justifyContent: 'center', overflow: 'hidden', flexShrink: 0
        }}>
          <SpritePortrait character={agent.character} scale={1} />
        </div>
        {/* Title + subtitle truncate; the control cluster never shrinks. At
            sidebar width the old header wrapped its 24-char display-font title
            onto three lines and "runs the floor" word-per-line under the two
            wide buttons — everything here is single-line by construction. */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{
            fontFamily: 'var(--cth-font-display)', fontSize: 10, lineHeight: '14px', color: 'var(--cth-ink-900)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
          }}>{t('commandCenter.title')}</div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 1, minWidth: 0 }}>
            <PixelBadge status={agent.status} />
            {agent.ptyId && (
              <span
                title={modelLabel}
                style={{
                  flex: '0 1 auto', minWidth: 0, fontSize: 12, color: 'var(--cth-ink-700)',
                  whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
                }}
              >{modelLabel}</span>
            )}
            <span style={{
              flex: '0 100 auto', minWidth: 0,
              fontSize: 12, color: 'var(--cth-ink-500)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
            }}>{t('commandCenter.runsTheFloor', { name: agent.name })}</span>
          </div>
        </div>
        {/* v0.3.4: floor-wide auto-delivery lives HERE (one switch for every
            agent's queue), and the IDE opens from agent level, not the toolbar.
            Short labels — the tooltips carry the full explanation. */}
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
          <PixelButton
            variant={floorDeliveryPaused ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => { void toggleFloorDelivery(); }}
          >
            <span
              className="cth-tip cth-tip-wrap"
              data-tip={floorDeliveryPaused
                ? t('commandCenter.deliveryPausedTitle')
                : t('commandCenter.deliveryOnTitle')}
              aria-label={floorDeliveryPaused
                ? t('commandCenter.deliveryResumeAria')
                : t('commandCenter.deliveryHoldAria')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <Icon name={floorDeliveryPaused ? 'pause' : 'play'} />
              {floorDeliveryPaused ? t('commandCenter.deliveryPaused') : t('commandCenter.deliveryAuto')}
            </span>
          </PixelButton>
          {/* Floor-level surface with no agent of its own: the honest target is
              whoever is selected, stated explicitly rather than left to the
              IDE's fallback so the intent is visible at the call site. */}
          <PixelButton variant="secondary" size="sm" onClick={() => {
            const s = useStore.getState();
            s.setIdeOpen(true, s.selectedId);
          }}>
            <span
              className="cth-tip cth-tip-wrap"
              data-tip={t('commandCenter.ideTitle')}
              aria-label={t('commandCenter.openIdeAria')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <Icon name="code" /> {t('commandCenter.ide')}
            </span>
          </PixelButton>
        </div>
      </div>

      {/* Tab bar — ONE row, tabs at their natural width, scrolling only if the
          panel is genuinely too narrow for all of them.

          This was an auto-fit grid of equal-width cells, which had a failure mode
          the equal widths caused: every column is sized to the WIDEST tab, so the
          track count is set by the longest label rather than by the total width
          the labels actually need. Adding a 12th tab tipped it over at fullscreen
          width and dropped `setup` onto a second row with most of the first row's
          space still unused — the tabs need ~1320px of content and had ~1610px.

          Content-sized tabs fit all twelve on one line with room to spare, and the
          `.cth-tabbar` rules in global.css (scrollbar-width: none, ::-webkit-
          scrollbar { height: 0 }) already exist for exactly this: a single row that
          scrolls with the scrollbar hidden. The grid never scrolled, so those rules
          have been dead code since it landed.

          Trade-off, deliberate: in the NARROW docked panel the far-right tabs now
          scroll out of view instead of wrapping to a visible second row. One row
          that sometimes needs a scroll beats two rows where one is nearly empty —
          and the grid's own reason for existing (keeping wrapped rows aligned)
          stops applying the moment there is only ever one row. */}
      <div className="cth-tabbar" style={{
        display: 'flex', gap: 4,
        // Docked in the sidebar the panel is narrow, so tabs WRAP: a second row
        // costs a few pixels of a tall column, while a horizontal scroll there
        // would hide half the tabs behind a gesture with no affordance.
        // In focus mode the panel is wide and vertical space is the scarce
        // resource, so it stays ONE row and scrolls instead. `.cth-tabbar` in
        // global.css already hides that scrollbar.
        flexWrap: fullscreen ? 'nowrap' : 'wrap',
        overflowX: fullscreen ? 'auto' : 'visible',
        padding: '6px 8px', background: 'var(--cth-cream-100)',
        borderBottom: '1px solid var(--cth-ink-700)', flexShrink: 0
      }}>
        {visibleTabs.map((tabDef) => (
          <button
            key={tabDef.key}
            onClick={() => setTab(tabDef.key)}
            style={{
              whiteSpace: 'nowrap',
              // grow to share any spare width (so the strip still spans the panel
              // exactly as the old grid did), never shrink below the label (a
              // squashed tab is unreadable — overflow into the scroll instead).
              flex: '1 0 auto',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4,
              padding: '4px 8px 3px', border: 'none', cursor: 'pointer',
              background: tab === tabDef.key ? `var(--cth-${agent.accent})` : 'var(--cth-cream-200)',
              // The selected tab is filled with the agent's accent, which is a
              // LIGHT colour in both themes. ink-900 flips to near-white in dark
              // mode, so the active tab's label was pale-on-pale — the one tab
              // you most need to read. On-accent text is dark in both themes.
              color: tab === tabDef.key ? 'var(--cth-on-accent)' : 'var(--cth-ink-900)',
              boxShadow: tab === tabDef.key
                ? 'inset 0 0 0 1px var(--cth-ink-300)'
                : 'inset 0 0 0 1px var(--cth-ink-100)',
              fontFamily: 'var(--cth-font-ui)', fontSize: 13
            }}
          >
            <Icon name={tabDef.icon} /> {t(tabDef.labelKey)}
            {tabDef.key === 'opportunities' && riskyOpportunities > 0 && (
              <span data-testid="opportunities-badge" style={{ background: 'var(--cth-coral)', color: 'var(--cth-on-accent)', fontSize: 11, padding: '0 5px', minWidth: 14, textAlign: 'center' }}>{riskyOpportunities}</span>
            )}
            {tabDef.key === 'results' && unseenResults > 0 && tab !== 'results' && (
              <span data-testid="results-badge" style={{ background: 'var(--cth-coral)', color: 'var(--cth-on-accent)', fontSize: 11, padding: '0 5px', minWidth: 14, textAlign: 'center' }}>{unseenResults}</span>
            )}
            {tabDef.key === 'feedback' && feedbackCount > 0 && (
              <span data-testid="feedback-badge" style={{ background: 'var(--cth-coral)', color: 'var(--cth-on-accent)', fontSize: 11, padding: '0 5px', minWidth: 14, textAlign: 'center' }}>{feedbackCount}</span>
            )}
          </button>
        ))}
      </div>

      {/* Body */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {tab === 'terminal' && (
          isFullscreenedHere ? (
            <Centered>{t('commandCenter.terminalFullscreen')}</Centered>
          ) : headlessBoss ? (
            <Centered>{t('sdkAgent.bossHeadlessTitle')}</Centered>
          ) : agent.ptyId ? (
            <>
              <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                <PtyTerminalView
                  key={terminalInstanceKey(agent.ptyId, agent.terminalGeneration)}
                  ptyId={agent.ptyId}
                  onStreamData={onPtyStream}
                  onUserPrompt={(t) => {
                    updateAgent(agent.id, { lastPrompt: t });
                    if (t.trim().toLowerCase() === '/clear') {
                      updateAgent(agent.id, { contextTokens: 0, contextLimit: undefined, progress: 0 });
                    }
                    void window.cth.historyAdd({ agentId: agent.id, cwd: agent.cwd, text: t });
                  }}
                  onToggleFullscreen={() => setFullscreen(fullscreen ? null : agent.id)}
                  fullscreen={fullscreen}
                  embedded={!fullscreen}
                />
              </div>
              <MessageQueueComposer agent={agent} />
            </>
          ) : (
            <Centered>{t('commandCenter.noTerminal', { name: agent.name })}</Centered>
          )
        )}
        {tab === 'floor' && <FloorTab seed={dispatchSeed} />}
        {tab === 'tasks' && <TasksKanban />}
        {tab === 'human' && <AskMeTab />}
        {tab === 'opportunities' && <OpportunitiesTab />}
        {tab === 'results' && <ResultsTab />}
        {tab === 'feedback' && <FeedbackPanel />}
        {tab === 'backlog' && <BacklogTab />}
        {tab === 'triggers' && <TriggersTab />}
        {tab === 'trigger-history' && <TriggerHistoryTab />}
        {tab === 'memory' && (
          <MemoryTab godId={agent.id} who={selectedMemoryAgent ?? undefined} onWho={setSelectedMemoryAgent} />
        )}
        {tab === 'graph' && (
          <MemoryGraphPanel
            godId={agent.id}
            onJumpToMemory={(id) => { setSelectedMemoryAgent(id); setTab('memory'); }}
          />
        )}
        {tab === 'activity' && <ActivityTab />}
        {tab === 'skills' && <SkillsTab agentCwd={agent.cwd} />}
        {tab === 'workers' && <WorkersTab />}
      </div>
    </PixelPanel>
  );
}

// ─── Floor tab — roster, model, dispatch, dirs, assistant ────────────────────

function bossEngineOf(a: Agent): AgentProvider { return inferAgentProvider(a.command, a.provider); }

function FloorTab({ seed }: { seed: { text: string; seq: number } }) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const agents = useStore((s) => s.agents);
  const restorableAgents = useStore((s) => s.restorableAgents);
  const boss = agents.find((a) => a.isGod);
  const bossId = boss?.id;
  const godName = boss?.name ?? 'the orchestrator';
  const select = useStore((s) => s.select);
  const updateAgent = useStore((s) => s.updateAgent);
  const toolCounts = useStore((s) => s.toolCounts);
  // Live OpenTelemetry per agent — merged into each agent card below (the old
  // standalone Fleet tab folded in here so the roster shows identity + controls
  // AND live cost/usage in one place).
  const { samples, spark, rate, lastTool, breakers } = useFleetTelemetry();
  const [repos, setRepos] = useState<string[]>([]);
  // Floor-wide token budget (drives the breaker); also the token-meter denominator.
  const [tokenCap, setTokenCap] = useState<number | undefined>(undefined);
  // Per-agent token limit (overrides the floor budget for that agent), keyed by id.
  const [agentTokenCaps, setAgentTokenCaps] = useState<Record<string, number>>({});
  // Per-agent auto-compact point (tokens), keyed by id; read by main at the next spawn.
  const [agentCompactAt, setAgentCompactAt] = useState<Record<string, number>>({});
  const [restarting, setRestarting] = useState<string | null>(null);
  const [engineProvider, setEngineProvider] = useState<AgentProvider>('claude');
  const [engineModel, setEngineModel] = useState<string | undefined>(undefined);
  const [restartErrors, setRestartErrors] = useState<Record<string, string>>({});
  // The harness's own default model (Settings → default model). Michael and every
  // new agent spawn on this, so the picker marks it — otherwise the only entry
  // reading "default" was the CLI's, which is a different thing entirely.
  const [defaultModel, setDefaultModel] = useState<string | undefined>(undefined);
  const [dispatchTo, setDispatchTo] = useState<string>(''); // '' = Michael decides
  const [dispatchText, setDispatchText] = useState('');
  const [dispatchMsg, setDispatchMsg] = useState<string | null>(null);
  // ── ISSUES section state ──
  const [issueRepo, setIssueRepo] = useState<string>('');
  const [issues, setIssues] = useState<GHIssue[]>([]);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [issuesError, setIssuesError] = useState<string | null>(null);

  // The Boss's pin and tiers live in config; stay current when the pin IPC rewrites it.
  const [bossCfg, setBossCfg] = useState<HarnessConfig | null>(null);
  useEffect(() => {
    void window.cth.getConfig().then(setBossCfg).catch(() => setBossCfg(null));
    const off = window.cth.onConfigChanged?.(setBossCfg);
    return () => { off?.(); };
  }, []);

  useEffect(() => {
    window.cth.getConfig().then((c) => {
      setRepos(c.registeredRepos ?? []);
      setTokenCap(c.costCapTokens);
      setAgentTokenCaps(c.agentTokenCaps ?? {});
      setAgentCompactAt(c.agentAutoCompactAt ?? {});
      const staleLocalChoice = c.godProvider === 'claude' && c.godModel === 'triage-local';
      setEngineProvider(c.godProvider ?? 'claude');
      setEngineModel(staleLocalChoice ? undefined : c.godModel);
      setDefaultModel(c.defaultModel);
    }).catch(() => { /* noop */ });
  }, []);


  // Seed the dispatch box from a task-card "assign" (keyed on seq so repeat
  // assigns re-prefill). seq === 0 is the untouched initial state — skip it.
  useEffect(() => {
    if (seed.seq > 0) setDispatchText(seed.text);
  }, [seed.seq, seed.text]);

  // Restart an agent's PTY in place. `resume:true` reattaches its prior Claude
  // conversation (`--resume <sessionId>`, resolved in the main process from the
  // hive registry by agent id) — this is "Restart & Continue": a clean re-draw
  // of the TUI in a fresh process WITHOUT losing the thread, which is the escape
  // hatch for a corrupted/garbled terminal (e.g. xterm reflow after dragging the
  // window between displays of different sizes). With `resume` unset it's the
  // old behavior: a model change that starts a fresh session.
  const restartWithModel = async (
    a: Agent,
    model: string | undefined,
    opts: {
      resume?: boolean;
      provider?: AgentProvider;
      /** Resume if we can, start fresh if we can't, instead of refusing.
       *  "Restart & Continue" wants the hard failure — continuing is the entire
       *  point, so silently starting a blank session would be worse than an
       *  error. A model change wants the soft one: the user asked to change
       *  model, and an agent with no recorded session still has to get one. */
      resumeOptional?: boolean;
    } = {}
  ) => {
    if (!a.ptyId) return true;
    setRestarting(a.id);
    setRestartErrors((errors) => ({ ...errors, [a.id]: '' }));
    try {
      const cfg = await window.cth.getConfig();
      // Respawn on the same CLI this agent already runs on (inferred from its
      // command if not explicitly tagged) so an Antigravity/Codex worker stays
      // on its own binary. tokenizeCommand keeps quoted model labels one arg.
      // opts.provider overrides the inferred provider — used when changing GOD's engine.
      const previousProvider = inferAgentProvider(a.command, a.provider);
      const provider = opts.provider ?? previousProvider;
      let resume = opts.resume === true && provider === previousProvider;
      if (opts.resume && !resume && !opts.resumeOptional) {
        throw new Error('Cannot resume a session through a different provider.');
      }
      let resumeSessionId: string | undefined;
      if (resume) {
        // A precondition miss is fatal for an explicit "continue", and merely
        // means "start fresh" for an opportunistic one (see resumeOptional).
        const giveUpOnResume = (reason: string) => {
          if (!opts.resumeOptional) throw new Error(reason);
          resume = false;
          resumeSessionId = undefined;
        };
        const registry = await window.cth.hiveRegistry();
        const recorded = registry.agents[a.id];
        resumeSessionId = recorded?.sessionId;
        // The roster's provider follows Edit Agent, but the recorded session
        // belongs to whichever CLI last ran; unset means a legacy Claude entry.
        const sessionProvider = recorded?.provider ?? 'claude';
        if (!resumeSessionId) {
          giveUpOnResume('No recorded session ID; current process was left running.');
        } else if (sessionProvider !== provider) {
          giveUpOnResume(
            `The recorded session is a ${sessionProvider} session and cannot continue in ${provider}. ` +
            'Pick a model from the menu to start a fresh session; current process was left running.'
          );
        } else if (provider === 'claude' && !(await window.cth.resolveSessionCwd(resumeSessionId))) {
          giveUpOnResume('Session transcript not found; current process was left running.');
        }
      }
      // Capture the live grid before replacing anything. Restart & Continue
      // recreates only this agent's xterm; model changes retain the old
      // in-place reset behavior.
      const oldEntry = acquireTerminal(a.ptyId);
      let cols = oldEntry.term.cols || 100;
      let rows = oldEntry.term.rows || 30;
      try {
        oldEntry.fit.fit();
        cols = oldEntry.term.cols;
        rows = oldEntry.term.rows;
      } catch { /* host not sized yet */ }

      if (!resume) {
        await window.cth.hiveSwitchHandoff(a.id, `${previousProvider}/${a.model ?? 'default'}`, `${provider}/${model ?? 'default'}`).catch(() => false);
      }
      const killed = await window.cth.killPty(a.ptyId);
      // A pty that is ALREADY gone is the state this kill was trying to reach, so
      // it is not a failure. This is the single most common way to arrive at
      // "Restart & Continue": the session died on its own — a crash, or Ctrl-C
      // twice — main dropped it from the session map, and kill then answers
      // `no pty: <id>`. Treating that as fatal aborted before the respawn and
      // turned the one situation the button exists for into a dead end.
      if (!killed.ok && !/^no pty:/.test(killed.error ?? '')) {
        throw new Error(killed.error ?? 'Could not stop the current process.');
      }
      if (resume) {
        // A blank xterm can retain corrupt renderer/DOM/subscription state even
        // after its PTY is healthy. Throw that one terminal away, acquire its
        // replacement BEFORE spawning (so startup output has a listener), then
        // bump the key so React remounts only this agent's terminal card.
        disposeTerminal(a.ptyId);
        acquireTerminal(a.ptyId);
        updateAgent(a.id, {
          terminalGeneration: (a.terminalGeneration ?? 0) + 1,
          status: 'idle',
          action: 'recreating terminal…'
        });
      } else {
        resetTerminal(a.ptyId);
      }
      const command = buildSpawnCommand(cfg, model, provider);
      const [exe, ...args] = tokenizeCommand(command.trim());
      const hive = {
        id: a.id,
        name: a.name,
        cwd: a.cwd,
        provider,
        isGod: a.isGod,
        isAssistant: a.isAssistant,
        role: roleForHiveSpawn(a)
      };
      const res = await window.cth.spawnPty({
        userStart: true,
        id: a.ptyId,
        cwd: a.cwd,
        command: exe,
        args,
        provider,
        cols,
        rows,
        hive,
        resume,
        resumeSessionId,
        requireResume: resume
      });
      if (!res.ok) throw new Error(res.error ?? 'Restart failed.');
      if (resume && res.resumed !== true) {
        throw new Error('Resume was refused; no replacement session was accepted.');
      }
      // A fresh session waits for its start prompt (cards, pending mail, the Boss's boot,
      // the handoff note); launch and restore-team type it, so this path must too.
      // Main drops the kickoff of a plain resume; a boot resume (card 2418) keeps its one line.
      if (res.kickoff) useStore.getState().enqueueMessage(a.id, res.kickoff);
      if (res.ok) {
        const launched = res.engine ?? { provider, model };
        const launchedCommand = res.engine ? buildSpawnCommand(cfg, launched.model, launched.provider) : command;
        // Record the model even on a resume. A same-provider model change now
        // RESUMES the session (that is the point — you keep the conversation and
        // just swap the model), so "resume ⇒ the model is unchanged" stopped
        // being true. Skipping the patch left the live process on the new model
        // while the selector and the persisted agent kept the old one, and the
        // next restore relaunched the old command. `command` is rebuilt from the
        // selected model above, so on a genuine no-change restart this is a no-op.
        const patch = resume
          ? {
              command: launchedCommand.trim(),
              ...launched,
              status: 'idle' as const,
              action: 'continuing…'
            }
          : {
              command: launchedCommand.trim(),
              ...launched,
              status: 'idle' as const,
              action: launched.provider === previousProvider ? 'restarting…' : `switching to ${providerPreset(launched.provider).label}…`
            };
        updateAgent(a.id, patch);
      }
      return true;
    } catch (error) {
      setRestartErrors((errors) => ({
        ...errors,
        [a.id]: error instanceof Error ? error.message : String(error)
      }));
      return false;
    } finally {
      setRestarting(null);
    }
  };

  const applyBossEngine = async (a: Agent) => {
    const currentEngine = bossEngineOf(a);
    if (engineProvider !== currentEngine &&
        !window.confirm(t('commandCenter.confirmRestartEngine', { name: a.name }))) {
      return;
    }

    setRestarting(a.id);
    setRestartErrors((errors) => ({ ...errors, [a.id]: '' }));
    // The pin saved before Apply; undefined until it is read. `changed`: Apply may have replaced it.
    let prevPin: { provider: string; model?: string } | null | undefined;
    let changed = false;
    try {
      const cfg = await window.cth.getConfig();
      prevPin = cfg.godPin ? { provider: cfg.godPin.provider, ...(cfg.godPin.model ? { model: cfg.godPin.model } : {}) } : null;
      if (cfg.godPin?.provider === 'claude' && cfg.godPin.model === 'triage-local') {
        changed = true;
        if (!(await window.cth.clearAgentPin(a.id))) throw new Error('Could not clear the Ollama pin.');
      }
      // Picking an engine here is a pin: it persists godPin and restarts at the Boss's next quiet point.
      // A refusal (ok false) comes before anything is stored; a throw or a failed restart comes after.
      const r = await window.cth.pinAgentModel(a.id, { provider: engineProvider, ...(engineModel ? { model: engineModel } : {}) })
        .catch((error) => { changed = true; throw error; });
      if (!r.ok) throw new Error(r.error ?? 'pin refused');
      if (r.restartFailed) { changed = true; throw new Error('The Boss restart could not start.'); }
    } catch (error) {
      let message = (error instanceof Error ? error.message : String(error)) || 'Apply failed.';
      if (changed && prevPin !== undefined) {
        // The pin path never writes the saved engine config, so only the pin needs putting back.
        const restored = await window.cth.restoreAgentPin(a.id, prevPin)
          .catch((e): { ok: boolean; error?: string } => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        if (!restored.ok) message = `${message} The previous pin could not be restored: ${restored.error ?? 'unknown error'}`;
      }
      setRestartErrors((errors) => ({ ...errors, [a.id]: message }));
    } finally {
      setRestarting(null);
    }
  };

  const dispatchOwners: Array<{ id: string; name: string }> = [
    ...agents.filter((a) => !a.isGod),
    ...restorableAgents
      .filter((a) => !a.isGod && !a.isAssistant && !agents.some((live) => live.id === a.id))
      .map((a) => ({ id: a.id, name: a.name })),
  ];

  // ALL human dispatch flows through the god — never directly into a worker's
  // inbox. Direct dispatch bypassed the orchestrator's whole job: no 4-part
  // contract, no card in tasks.json, no board awareness — and the old
  // 'broadcast' DEFAULT sent the same task to every worker at once. A worker
  // picked in the dropdown is forwarded as a SUGGESTION the god may follow.
  const dispatch = async () => {
    const body = dispatchText.trim();
    if (!body) return;
    const suggested = dispatchTo ? dispatchOwners.find((a) => a.id === dispatchTo) : undefined;
    const full = suggested
      ? `${body}\n\n${t('commandCenter.dispatchSuggestion', { name: suggested.name, id: suggested.id })}`
      : body;
    const res = await window.cth.hiveSend(
      { to: 'god', act: 'request', subject: t('commandCenter.taskFromHuman'), body: full },
      'human'
    );
    setDispatchText('');
    setDispatchMsg(res.ok
      ? suggested
        ? t('commandCenter.sentToWithSuggestion', { godName, name: suggested.name })
        : t('commandCenter.sentToMichael', { godName })
      : t('commandCenter.dispatchFailed', { error: res.error ?? '?' }));
    setTimeout(() => setDispatchMsg(null), 4000);
  };

  const fetchIssues = async () => {
    const repo = issueRepo || repos[0];
    if (!repo) { setIssuesError('No repo selected.'); return; }
    setIssuesLoading(true);
    setIssuesError(null);
    try {
      const res = await window.cth.githubIssues(repo);
      if (res.ok) {
        setIssues((res.issues ?? []).slice(0, 10));
      } else {
        setIssues([]);
        setIssuesError(res.error ?? 'Failed to fetch issues.');
      }
    } catch (e) {
      setIssues([]);
      setIssuesError(e instanceof Error ? e.message : String(e));
    } finally {
      setIssuesLoading(false);
    }
  };

  const assignIssue = (issue: GHIssue) => {
    const body = (issue.body ?? '').slice(0, 200);
    setDispatchText(`GitHub Issue #${issue.number}: ${issue.title}\n\n${body}\n\nURL: ${issue.url}`);
    setDispatchTo(''); // Michael decomposes and assigns — no more broadcast blasts
  };

  // Set/clear one agent's token limit atomically in main. Renderer config objects
  // are snapshots, so persisting this whole map could clobber a cap added by the
  // hire flow after this panel loaded.
  const setAgentCap = (id: string, tokens: number | undefined) => {
    setAgentTokenCaps((current) => {
      const optimistic = { ...current };
      if (tokens && tokens > 0) optimistic[id] = tokens;
      else delete optimistic[id];
      return optimistic;
    });
    void window.cth.setAgentTokenCap(id, tokens).then((updated) => {
      setAgentTokenCaps(updated.agentTokenCaps ?? {});
    }).catch(() => {
      // Reconcile a failed optimistic edit with the persisted source of truth.
      void window.cth.getConfig().then((current) => {
        setAgentTokenCaps(current.agentTokenCaps ?? {});
      }).catch(() => { /* noop */ });
    });
  };

  // Set/clear one agent's auto-compact point (entered in k tokens) atomically in main; an out-of-range
  // entry is clamped to the allowed range. The new value applies from the next fresh session or restart.
  const setCompactAt = (id: string, thousands: number | undefined) => {
    const tokens = thousands === undefined
      ? undefined
      : Math.min(MAX_AUTO_COMPACT_AT, Math.max(MIN_AUTO_COMPACT_AT, Math.round(thousands * 1000)));
    void window.cth.setAgentAutoCompactAt(id, tokens)
      .then((updated) => setAgentCompactAt(updated.agentAutoCompactAt ?? {}))
      .catch(() => { void window.cth.getConfig().then((c) => setAgentCompactAt(c.agentAutoCompactAt ?? {})).catch(() => { /* noop */ }); });
  };

  // The token meter is scaled to the agent's own limit when set, else the floor
  // token budget — so each bar reads as "tokens used vs budget" with the remaining
  // headroom visible, never pinned to a useless 100%.
  const floorCap = tokenCap && tokenCap > 0 ? tokenCap : DEFAULT_TOKEN_CAP;
  // Fleet totals across the roster (for the AGENTS summary band).
  let sumTokens = 0, sumInput = 0, sumCacheRead = 0, sumRate = 0;
  for (const a of agents) {
    const s = samples[a.id];
    if (s) {
      sumTokens += s.input + s.output + s.cacheRead + s.cacheCreation;
      sumInput += s.input + s.cacheRead + s.cacheCreation;
      sumCacheRead += s.cacheRead;
    }
    sumRate += rate[a.id] ?? 0;
  }
  const fleetCachePct = sumInput > 0 ? Math.round((sumCacheRead / sumInput) * 100) : 0;

  return (
    <Scroll>
      <Section title={t('commandCenter.dispatchViaMichael', { godName: godName.toUpperCase() })}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
          <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, color: 'var(--cth-ink-500)', flexShrink: 0 }}>
            {t('commandCenter.suggestedOwner')}
          </span>
          <Select value={dispatchTo} onChange={setDispatchTo}>
            <option value="">{t('commandCenter.michaelDecides', { godName })}</option>
            {dispatchOwners.map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </Select>
        </div>
        <textarea
          dir={rtl ? 'auto' : undefined}
          value={dispatchText}
          onChange={(e) => setDispatchText(e.target.value)}
          rows={2}
          placeholder={t('commandCenter.dispatchPlaceholder', { godName })}
          style={textareaStyle}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
          <PixelButton variant="primary" size="sm" onClick={dispatch} disabled={!dispatchText.trim()}>
            {t('commandCenter.dispatch')}
          </PixelButton>
          {dispatchMsg && <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{dispatchMsg}</span>}
        </div>
      </Section>

      <Section title={t('commandCenter.agents')}>
        {agents.map((a) => {
          const agentProvider = inferAgentProvider(a.command, a.provider);
          const agentPreset = providerPreset(agentProvider);
          const sample = samples[a.id];
          const breaker = breakers[a.id];
          const armed = !!breaker && (breaker.level === 'constrained' || breaker.level === 'stopped');
          const tokens = sample ? sample.input + sample.output + sample.cacheRead + sample.cacheCreation : 0;
          // The per-agent cap is measured in WORK tokens — input + output + cache
          // writes, cache reads excluded (breaker.ts, #189) — so the meter against
          // that cap reads the same figure; otherwise a cache-heavy agent shows a
          // full red bar while the breaker is (correctly) calm. The floor budget
          // sums all kinds, so its meter keeps `tokens`; the count beside the bar
          // stays the all-kinds spend either way.
          const workTokens = sample ? sample.input + sample.output + sample.cacheCreation : 0;
          const agentCap = agentTokenCaps[a.id]; // per-agent limit, if set
          const hasAgentCap = !!agentCap && agentCap > 0;
          const denom = hasAgentCap ? agentCap : floorCap;
          const used = hasAgentCap ? workTokens : tokens;
          const pct = Math.min(100, Math.round((used / denom) * 100));
          const meterColor = armed || pct >= 90 ? 'var(--cth-coral)' : pct >= 60 ? 'var(--cth-lemon)' : 'var(--cth-mint)';
          // Sparkline only when the agent is actually burning tokens; otherwise the
          // flat baseline is just a mystery line. Label it with the live rate.
          const sparkSeries = spark[a.id] ?? [];
          const hasSpark = sparkSeries.some((v) => v > 0);
          const rateVal = Math.round(rate[a.id] ?? 0);
          const rateLabel = rateVal > 0 ? `${fmtTokens(rateVal)}/m` : 'rate';
          const currentModelKnown = modelsForProvider(agentProvider)
            .some((model) => model.id === a.model);
          return (
          <div key={a.id} style={{
            display: 'flex', flexDirection: 'column', gap: 4,
            padding: 6, marginBottom: 6,
            background: armed ? 'var(--cth-coral-light)' : 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{
                width: 24, height: 24, background: `var(--cth-${a.accent}-light)`,
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                display: 'flex', alignItems: 'flex-end', justifyContent: 'center', overflow: 'hidden', flexShrink: 0
              }}>
                <SpritePortrait character={a.character} scale={1} />
              </div>
              <button
                onClick={() => select(a.id)}
                style={{
                  border: 'none', background: 'transparent', cursor: 'pointer', padding: 0,
                  fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
                }}
              >{a.name}{a.isGod ? t('commandCenter.godTag') : ''}</button>
              <PixelBadge status={armed ? 'looping' : a.status} />
              {armed && <span title={breaker?.reason} style={{ color: 'var(--cth-coral)', fontSize: 12 }}>⚠</span>}
              <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--cth-ink-500)' }}>
                {t('commandCenter.toolCalls', { count: toolCounts[a.id] ?? 0 })}
              </span>
              <TokenLimitEditor value={agentCap} onSet={(t) => setAgentCap(a.id, t)} />
            </div>
            <div style={{ fontSize: 11, color: 'var(--cth-ink-500)', wordBreak: 'break-all' }}>{a.cwd}</div>
            {/* Live telemetry (folded in from the old Fleet tab) */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {hasSpark ? (
                <span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-500)', flexShrink: 0 }}>{rateLabel}</span>
                  <Sparkline series={sparkSeries} />
                </span>
              ) : (
                <span style={{ flex: 1 }} />
              )}
              {lastTool[a.id] && (
                <span style={{
                  fontSize: 10, lineHeight: '14px', padding: '0 5px', flexShrink: 0,
                  background: 'var(--cth-paper-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', color: 'var(--cth-ink-700)'
                }}>{lastTool[a.id]}</span>
              )}
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-300)', flexShrink: 0 }}>{t('commandCenter.budget')}</span>
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-900)', width: 56, textAlign: 'right' }}>{fmtTokens(tokens)}</span>
              <div
                title={t('commandCenter.meterTitle', {
                  used: used.toLocaleString(),
                  limit: denom.toLocaleString(),
                  note: hasAgentCap ? t('commandCenter.agentLimit') : t('commandCenter.floorBudget')
                })}
                style={{ width: 96, height: 8, background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', flexShrink: 0 }}
              >
                <div style={{ width: `${pct}%`, height: '100%', background: meterColor }} />
              </div>
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)', width: 30, textAlign: 'right' }}>{pct}%</span>
            </div>
            {/* Context window — the SAME exact statusLine-fed numbers as the
                avatar-card gauge (tokens currently in the window vs the real
                200k/1M size). Distinct from the cumulative budget meter above,
                which keeps growing forever and pins at 100% — that one is
                spend, this one is headroom before compaction. */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ flex: 1 }} />
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-300)', flexShrink: 0 }}>{t('commandCenter.ctx')}</span>
              {a.contextTokens !== undefined && a.contextLimit ? (() => {
                const cpct = Math.min(100, Math.round((a.contextTokens! / a.contextLimit!) * 100));
                const ccolor = cpct >= 88 ? 'var(--cth-coral)' : cpct >= 75 ? 'var(--cth-lemon)' : `var(--cth-${a.accent})`;
                return (
                  <>
                    <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-900)', width: 56, textAlign: 'right' }}>
                      {fmtTokens(a.contextTokens!)}
                    </span>
                    <div
                      title={t('commandCenter.contextTitle', {
                        used: a.contextTokens!.toLocaleString(),
                        limit: a.contextLimit!.toLocaleString(),
                        pct: cpct
                      })}
                      style={{ width: 96, height: 8, background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', flexShrink: 0 }}
                    >
                      <div style={{ width: `${cpct}%`, height: '100%', background: ccolor }} />
                    </div>
                    <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)', width: 30, textAlign: 'right' }}>{cpct}%</span>
                  </>
                );
              })() : (
                <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-300)' }}>
                  {t('commandCenter.noStatusTick')}
                </span>
              )}
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-300)', flexShrink: 0 }}>{t('commandCenter.compactAt')}</span>
              <input
                key={`${a.id}:${agentCompactAt[a.id] ?? ''}`}
                type="number"
                min={MIN_AUTO_COMPACT_AT / 1000}
                max={MAX_AUTO_COMPACT_AT / 1000}
                step={10}
                defaultValue={agentCompactAt[a.id] !== undefined ? agentCompactAt[a.id] / 1000 : ''}
                placeholder={t('commandCenter.compactAtDefault')}
                title={t('commandCenter.compactAtTitle', { min: MIN_AUTO_COMPACT_AT / 1000 })}
                aria-label={t('commandCenter.compactAt')}
                onBlur={(e) => {
                  const raw = e.currentTarget.value.trim();
                  const next = raw === '' ? undefined : Number(raw);
                  if (next !== undefined && !Number.isFinite(next)) return;
                  const prev = agentCompactAt[a.id] !== undefined ? agentCompactAt[a.id] / 1000 : undefined;
                  if (next !== undefined) {
                    const clamped = Math.min(MAX_AUTO_COMPACT_AT, Math.max(MIN_AUTO_COMPACT_AT, Math.round(next * 1000))) / 1000;
                    e.currentTarget.value = String(clamped);
                  }
                  if (next !== prev) setCompactAt(a.id, next);
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                style={{ width: 56, fontFamily: 'var(--cth-font-mono)', fontSize: 11, flexShrink: 0 }}
              />
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, color: 'var(--cth-ink-300)', flexShrink: 0 }}>k</span>
            </div>
            {/* Non-god agents get the cross-provider model picker + restart controls
                here. The GOD agent's model lives in the engine row below
                (provider+model+apply), so we DON'T render this second selector for
                it — one model picker, not two. */}
            {!a.isGod && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Select
                value={encodeProviderModel(agentProvider, a.model)}
                disabled={restarting === a.id}
                onChange={(value) => {
                  const choice = decodeProviderModel(value);
                  if (!choice) return;
                  // Switching model within the SAME provider continues the
                  // conversation — that's the whole point of switching mid-task
                  // ("this got hard, go up a tier"), and starting fresh threw
                  // away the context that made the switch necessary.
                  // `resume` is best-effort: restartWithModel already refuses it
                  // across providers, and falls back to a fresh session when no
                  // session id or transcript is recorded.
                  void restartWithModel(a, choice.model, {
                    provider: choice.provider,
                    resume: choice.provider === agentProvider,
                    resumeOptional: true
                  });
                }}
              >
                {(!agentPreset.supportsModel || !currentModelKnown) && (
                  <option value={encodeProviderModel(agentProvider, a.model)}>
                    {agentPreset.label} · {a.model ?? 'current'}
                  </option>
                )}
                {modelProvidersForAgent(a.isGod).map((preset) => (
                  <optgroup key={preset.id} label={preset.label}>
                    {modelsForProvider(preset.id).map((model) => {
                      // `defaultModel` is a Claude model id, so it can only mark
                      // an entry in the Claude group.
                      const isHarnessDefault = preset.id === 'claude'
                        && !!defaultModel && model.id === defaultModel;
                      return (
                        <option
                          key={`${preset.id}:${model.id ?? 'cli-default'}`}
                          value={encodeProviderModel(preset.id, model.id)}
                          title={model.title}
                        >
                          {model.label}{isHarnessDefault ? ' · default' : ''}
                        </option>
                      );
                    })}
                  </optgroup>
                ))}
              </Select>
              <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
                {restarting === a.id
                  ? t('common.restarting')
                  : t('commandCenter.modelRestarts', { provider: agentPreset.label })}
              </span>
              {/* Restart & Continue — kill + respawn keeping the SAME model and
                  resuming the prior conversation (--resume). Use this to redraw a
                  garbled TUI (e.g. after dragging the window across displays)
                  without losing the thread. */}
              {(agentProvider === 'claude' || agentPreset.resumeFlag || agentPreset.resumeSubcommand) && <>
                <span style={{ flex: 1 }} />
                <PixelButton
                  variant="secondary"
                  size="sm"
                  disabled={restarting === a.id}
                  onClick={() => restartWithModel(a, a.model, { resume: true })}
                >
                  <span title={t('commandCenter.restartContinueTitle')}>
                    {t('commandCenter.restartContinue')}
                  </span>
                </PixelButton>
              </>}
            </div>
            )}
            {restartErrors[a.id] && (
              <div style={{ fontSize: 11, color: 'var(--cth-coral)' }}>
                {restartErrors[a.id]}
              </div>
            )}
            {a.isGod && (() => {
              const godPin: AgentModelEntry | undefined = bossCfg?.godPin;
              const placement = { unity: false, extraDirs: 0, isGod: true };
              const bossPin = godPin;
              const bossTiers = parseModelTiers(bossCfg?.modelTiers);
              const bossWalk = resolveAgentWalk({ isGod: true, tiers: bossTiers, agentTier: bossCfg?.godTier ?? 'medium', nowMs: 0, noSonnet: undefined, exclusion: (e) => entryExclusion(e, placement) });
              const pinChoices: AgentModelEntry[] = [];
              for (const tr of bossWalk.tiers) {
                const entries = tr === 'strong' && bossWalk.mediumFallback ? [bossWalk.mediumFallback] : bossTiers[tr];
                for (const e of entries) {
                  if (entryExclusion(e, placement)) continue;
                  if (pinChoices.some((c) => c.provider === e.provider && c.model === e.model)) continue;
                  pinChoices.push(e);
                }
              }
              const pinKey = (e: AgentModelEntry) => `${e.provider}:${e.model ?? ''}`;
              const pinExclusion = bossPin ? entryExclusion(bossPin, placement) : undefined;
              const showErr = (msg: string) => setRestartErrors((errors) => ({ ...errors, [a.id]: msg }));
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }} data-testid="boss-pin">
                  <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', flexShrink: 0 }}>Pin</span>
                  <WithQueuedPin
                    agentId={a.id} name={a.name} pin={bossPin}
                    stored={bossPin && (
                      <span style={{ fontSize: 12, color: 'var(--cth-ink-900)', overflowWrap: 'anywhere' }}>
                        {tierEntryText(bossPin)}
                        {pinExclusion && <span style={{ color: 'var(--cth-coral)' }}> (not used: {pinExclusion})</span>}
                      </span>
                    )}
                    clear={(title) => (
                      <PixelButton variant="secondary" size="sm" title={title} onClick={() => { showErr(''); void window.cth.clearAgentPin(a.id); }}>clear pin</PixelButton>
                    )}
                  >{(placeholder) => (<>
                    <select
                      value=""
                      disabled={pinChoices.length === 0}
                      onChange={(e) => {
                        const choice = pinChoices.find((c) => pinKey(c) === e.target.value);
                        if (!choice) return;
                        showErr('');
                        void window.cth.pinAgentModel(a.id, { provider: choice.provider, ...(choice.model ? { model: choice.model } : {}) })
                          .then((r) => { if (!r.ok) showErr(r.error ?? 'pin refused'); });
                      }}
                      style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, padding: '2px 4px', background: 'var(--cth-cream-100)', color: 'var(--cth-ink-900)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)' }}
                    >
                      <option value="">{placeholder}</option>
                      {pinChoices.map((c) => <option key={pinKey(c)} value={pinKey(c)}>{tierEntryText(c)}</option>)}
                    </select>
                  </>)}</WithQueuedPin>
                </div>
              );
            })()}
            {a.isGod && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', flexShrink: 0 }}>{t('commandCenter.engine')}</span>
                <Select
                  value={engineProvider}
                  disabled={restarting === a.id}
                  onChange={(v) => {
                    const p = v as AgentProvider;
                    setEngineProvider(p);
                    const preset = AGENT_PROVIDER_PRESETS.find((x) => x.id === p);
                    setEngineModel(preset?.recommendedOrchestratorModel);
                  }}
                >
                  {AGENT_PROVIDER_PRESETS.filter((p) => canReceiveInbox(p.id)).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}{p.id === 'claude' ? ' ★' : ''}
                    </option>
                  ))}
                </Select>
                <Select
                    value={engineModel ?? ''}
                    disabled={restarting === a.id}
                    onChange={(v) => setEngineModel(v || undefined)}
                  >
                    {modelsForProvider(engineProvider).map((m) => (
                      <option key={m.label} value={m.id ?? ''} title={m.title}>{m.label}</option>
                    ))}
                  </Select>
                <PixelButton
                  variant="secondary"
                  size="sm"
                  disabled={restarting === a.id}
                  onClick={() => applyBossEngine(a)}
                >
                  {restarting === a.id ? t('common.restarting') : t('commandCenter.apply')}
                </PixelButton>
                {/* Redraw a garbled terminal without losing the thread (resume the
                    SAME engine+model). Kept here since the god has no per-agent row above. */}
                <PixelButton
                  variant="secondary"
                  size="sm"
                  disabled={restarting === a.id}
                  onClick={() => restartWithModel(a, a.model, { resume: true })}
                >
                  <span title={t('commandCenter.restartContinueTitle', { name: a.name })}>
                    {t('commandCenter.restartContinue')}
                  </span>
                </PixelButton>
              </div>
            )}
          </div>
          );
        })}
        {/* Fleet summary band */}
        <div style={{
          display: 'flex', gap: 14, marginTop: 2, padding: '6px 8px',
          background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
          fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-900)', flexWrap: 'wrap'
        }}>
          <span>Σ <strong>{fmtTokens(sumTokens)}</strong> {t('costHud.tok')}</span>
          <span style={{ color: 'var(--cth-ink-700)' }}>{t('commandCenter.fleetInputs', { value: fmtTokens(sumInput), pct: fleetCachePct })}</span>
          <span style={{ color: 'var(--cth-ink-700)' }}>{t('commandCenter.fleetRate', { value: Math.round(sumRate).toLocaleString() })}</span>
        </div>
        <div style={{ marginTop: 6 }}>
          <Muted>
            {t('commandCenter.telemetryNote', { cap: fmtTokens(floorCap) })}
            {tokenCap && tokenCap > 0 ? '' : t('commandCenter.defaultBudgetNote')}
          </Muted>
        </div>
      </Section>

      <DormantSection />
      <ArchivedSection />


      <Section title={t('commandCenter.directories')}>
        {repos.length === 0 && <Muted>{t('commandCenter.noRepos')}</Muted>}
        {repos.map((r) => (
          <div key={r} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
            <span style={{ flex: 1, fontSize: 12, color: 'var(--cth-ink-700)', wordBreak: 'break-all' }}>{r}</span>
            <button
              onClick={() => window.cth.openTerminalAt(r)}
              title={t('commandCenter.openInTerminal')}
              style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-500)' }}
            ><Icon name="terminal" /></button>
          </div>
        ))}
      </Section>

      <Section title={t('commandCenter.issues')}>
        {repos.length === 0 && <Muted>{t('commandCenter.noRepos')}</Muted>}
        {repos.length > 0 && (
          <>
            <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
              <Select value={issueRepo || repos[0]} onChange={setIssueRepo}>
                {repos.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </Select>
              <PixelButton variant="primary" size="sm" onClick={fetchIssues} disabled={issuesLoading}>
                {issuesLoading ? t('commandCenter.fetching') : t('commandCenter.fetchIssues')}
              </PixelButton>
            </div>
            {issuesError && (
              <div style={{
                fontSize: 12, color: 'var(--cth-ink-700)', marginBottom: 6,
                padding: 6, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                wordBreak: 'break-word'
              }}>{issuesError}</div>
            )}
            {!issuesError && !issuesLoading && issues.length === 0 && <Muted>{t('commandCenter.noIssues')}</Muted>}
            {issues.map((issue) => (
              <div key={issue.number} style={{
                display: 'flex', flexDirection: 'column', gap: 4,
                padding: 6, marginBottom: 6,
                background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
              }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                  <span style={{ fontSize: 12, color: 'var(--cth-ink-900)', flex: 1, wordBreak: 'break-word' }}>
                    <strong>#{issue.number}</strong> {issue.title}
                  </span>
                  <PixelButton variant="secondary" size="sm" onClick={() => assignIssue(issue)}>
                    {t('commandCenter.assign')}
                  </PixelButton>
                </div>
                {issue.labels.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {issue.labels.map((label) => (
                      <span key={label} style={{
                        fontSize: 10, lineHeight: '14px', padding: '0 5px',
                        background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
                        color: 'var(--cth-ink-700)'
                      }}>{label}</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </>
        )}
      </Section>
    </Scroll>
  );
}

// ─── Archived agents — retained + flagged, kept off the floor ────────────────

function ArchivedSection() {
  const { t } = useTranslation();
  const archivedAgents = useStore((s) => s.archivedAgents);
  const removeArchivedAgent = useStore((s) => s.removeArchivedAgent);
  const reopenArchivedAgent = useStore((s) => s.reopenArchivedAgent);
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  useEffect(() => { void window.cth.getConfig().then(setConfig).catch(() => { /* restore falls back */ }); }, []);
  const { restoring, restoreTeam } = useRestoreTeam(config);
  const reopen = (id: string): void => {
    reopenArchivedAgent(id);
    void restoreTeam(id);
  };
  if (archivedAgents.length === 0) return null;
  return (
    <Section title={t('commandCenter.archived', { count: archivedAgents.length })}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          padding: '2px 8px 1px', border: 'none', cursor: 'pointer',
          background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
          fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)',
          marginBottom: open ? 6 : 0
        }}
      >{open ? '▾' : '▸'} {open ? t('commandCenter.hideClosed') : t('commandCenter.showClosed')}</button>
      {open && archivedAgents.map((a) => (
        <div key={a.id} style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: 6, marginBottom: 6, opacity: 0.7,
          background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
        }}>
          <div style={{
            width: 24, height: 24, background: `var(--cth-${a.accent}-light)`,
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
            display: 'flex', alignItems: 'flex-end', justifyContent: 'center', overflow: 'hidden', flexShrink: 0
          }}>
            <SpritePortrait character={a.character} scale={1} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-700)' }}>{a.name}</div>
            <div style={{ fontSize: 11, color: 'var(--cth-ink-500)', wordBreak: 'break-all' }}>{a.cwd}</div>
          </div>
          <button
            onClick={() => reopen(a.id)}
            disabled={restoring}
            title={t('commandCenter.reopenTitle', { name: a.name })}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0,
              padding: '2px 8px 1px', border: 'none', cursor: restoring ? 'default' : 'pointer',
              background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
              fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
            }}
          ><Icon name="play" /> {t('commandCenter.reopen')}</button>
          <button
            onClick={() => removeArchivedAgent(a.id)}
            title={t('commandCenter.forgetTitle', { name: a.name })}
            style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-ink-500)', flexShrink: 0 }}
          ><Icon name="x" /></button>
        </div>
      ))}
    </Section>
  );
}

/** Agents on the roster that have not started this launch. They are not on the floor,
 *  so this and the strip are where they can be seen and started by hand. */
function DormantSection() {
  const { t } = useTranslation();
  const restorable = useStore((s) => s.restorableAgents);
  const [config, setConfig] = useState<HarnessConfig | null>(null);
  useEffect(() => { void window.cth.getConfig().then(setConfig).catch(() => { /* restore falls back */ }); }, []);
  const { restoring, restoreTeam } = useRestoreTeam(config);
  const dormant = restorable.filter((a) => !a.isGod && !a.isAssistant);
  const { retire } = useRetireAgent();
  if (dormant.length === 0) return null;
  return (
    <Section title={t('commandCenter.dormantTitle', { count: dormant.length })}>
      {dormant.map((a) => (
        <div key={a.id} style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: 6, marginBottom: 6, opacity: 0.8,
          background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
        }}>
          <div style={{
            width: 24, height: 24, background: `var(--cth-${a.accent}-light)`,
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
            display: 'flex', alignItems: 'flex-end', justifyContent: 'center', overflow: 'hidden', flexShrink: 0
          }}>
            <SpritePortrait character={a.character} scale={1} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-700)' }}>{a.name}</span>
              <PixelBadge status="dormant" />
            </div>
            <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>{t('agentStrip.dormantInfo')}</div>
          </div>
          <button
            onClick={() => { void restoreTeam(a.id); }}
            disabled={restoring}
            title={t('agentStrip.startDormant', { name: a.name })}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0,
              padding: '2px 8px 1px', border: 'none', cursor: restoring ? 'default' : 'pointer',
              background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
              fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
            }}
          ><Icon name="play" /> {t('commandCenter.startDormant')}</button>
          <button
            onClick={() => { void retire(a); }}
            title={t('commandCenter.retireTitle', { name: a.name })}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0,
              padding: '2px 8px 1px', border: 'none', cursor: 'pointer',
              background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
              fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-700)'
            }}
          >{t('commandCenter.retire')}</button>
        </div>
      ))}
    </Section>
  );
}

// ─── Memory tab ──────────────────────────────────────────────────────────────

function MemoryTab({ godId, who: controlledWho, onWho }: { godId: string; who?: string; onWho?: (id: string) => void }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  // Selection is controllable from the graph tab; falls back to local state.
  const [internalWho, setInternalWho] = useState<string>(godId);
  const who = controlledWho ?? internalWho;
  const setWho = onWho ?? setInternalWho;
  const [mem, setMem] = useState('');
  const [query, setQuery] = useState('');
  const [searchOut, setSearchOut] = useState('');
  const [busy, setBusy] = useState(false);
  // Full-text search across hive files (board, tasks, memory) — additive.
  const [textQuery, setTextQuery] = useState('');
  const [textResults, setTextResults] = useState<Array<{ source: string; excerpt: string }>>([]);
  const [textSearched, setTextSearched] = useState(false);
  const [textBusy, setTextBusy] = useState(false);

  useEffect(() => {
    window.cth.hiveMemory(who).then(setMem).catch(() => setMem(''));
  }, [who]);

  const search = async () => {
    if (!query.trim()) return;
    setBusy(true);
    try {
      const res = await window.cth.searchMemory(query.trim());
      setSearchOut(res.ok ? (res.output || t('commandCenter.searchNoMatch')) : `${t('commandCenter.dispatchFailed', { error: res.error })}`);
    } finally { setBusy(false); }
  };

  const textSearch = async () => {
    if (!textQuery.trim()) return;
    setTextBusy(true);
    try {
      const res = await window.cth.textSearch(textQuery.trim());
      setTextResults(res.ok ? res.results.slice(0, 10) : []);
    } catch { setTextResults([]); }
    finally { setTextBusy(false); setTextSearched(true); }
  };

  return (
    <Scroll>
      <Section title={t('commandCenter.textSearch')}>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            value={textQuery}
            onChange={(e) => setTextQuery(e.target.value)}
            onKeyDown={(e) => { if (isComposingKey(e)) return; if (e.key === 'Enter') textSearch(); }}
            placeholder={t('commandCenter.textSearchPlaceholder')}
            style={{ ...textareaStyle, height: 30 }}
          />
          <PixelButton variant="primary" size="sm" onClick={textSearch} disabled={textBusy || !textQuery.trim()}>
            {textBusy ? '…' : t('common.search')}
          </PixelButton>
        </div>
        {textResults.length > 0 && (
          <div style={{ marginTop: 6 }}>
            {textResults.map((r, i) => (
              <div key={i} style={{ marginBottom: 4 }}>
                <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)' }}>{r.source}</div>
                <Pre>{r.excerpt}</Pre>
              </div>
            ))}
          </div>
        )}
        {textSearched && textResults.length === 0 && <Muted>{t('commandCenter.nothingMatched')}</Muted>}
      </Section>

      <Section title={t('commandCenter.semanticSearch')}>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (isComposingKey(e)) return; if (e.key === 'Enter') search(); }}
            placeholder={t('commandCenter.semanticPlaceholder')}
            style={{ ...textareaStyle, height: 30 }}
          />
          <PixelButton variant="primary" size="sm" onClick={search} disabled={busy || !query.trim()}>
            {busy ? '…' : t('common.search')}
          </PixelButton>
        </div>
        {searchOut && <Pre>{searchOut}</Pre>}
      </Section>

      <Section title={t('commandCenter.memoryFile')}>
        <Select value={who} onChange={setWho}>
          {agents.map((a) => (<option key={a.id} value={a.id}>{a.name}</option>))}
        </Select>
        <Pre>{mem || t('commandCenter.noMemory')}</Pre>
      </Section>
    </Scroll>
  );
}

// ─── Fleet telemetry bits (folded into the Floor AGENTS cards) ───────────────

/** Block-character sparkline of recent token deltas — neo-brutalist mono. */
function Sparkline({ series }: { series: number[] }) {
  const blocks = '▁▂▃▄▅▆▇█';
  const max = Math.max(1, ...series);
  const text = series.length
    ? series.map((v) => blocks[Math.min(blocks.length - 1, Math.round((v / max) * (blocks.length - 1)))]).join('')
    : '▁▁▁▁▁▁';
  return (
    <span style={{ flex: 1, fontFamily: 'var(--cth-font-mono)', fontSize: 12, lineHeight: '12px', color: 'var(--cth-sky)', whiteSpace: 'nowrap', overflow: 'hidden', minWidth: 0 }}>
      {text}
    </span>
  );
}

/** Compact token count: 1K / 10K / 100K / 1M / 100M / 1B (trailing .0 trimmed). */
function fmtTokens(n: number): string {
  if (n >= 1e9) return `${+(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

/** Per-agent token-limit control (top-right of each agent card). Shows the
 *  current limit as a lemon chip, or "set limit"; click to edit a token number.
 *  Enter / ✓ / blur commit; Escape cancels. */
function TokenLimitEditor({ value, onSet }: { value?: number; onSet: (tokens: number | undefined) => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value != null ? String(value) : '');
  const skipBlur = useRef(false);
  const commit = () => {
    const raw = text.trim();
    const n = raw === '' ? undefined : Number(raw);
    onSet(typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);
    setEditing(false);
  };
  if (!editing) {
    return (
      <button
        onClick={() => { setText(value != null ? String(value) : ''); setEditing(true); }}
        title={t('commandCenter.tokenLimitTitle')}
        style={{
          flexShrink: 0, padding: '1px 6px', border: 'none', cursor: 'pointer',
          background: value && value > 0 ? 'var(--cth-lemon)' : 'var(--cth-cream-200)',
          boxShadow: `inset 0 0 0 1px ${value && value > 0 ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)'}`,
          fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-900)'
        }}
      >{value && value > 0
        ? <>{t('commandCenter.tokenLimit', { value: fmtTokens(value) })}</>
        : t('commandCenter.setLimit')}</button>
    );
  }
  return (
    <span style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
      <input
        type="number" min="0" step="100000" value={text} autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (isComposingKey(e)) return;
          if (e.key === 'Enter') commit();
          else if (e.key === 'Escape') { skipBlur.current = true; setEditing(false); }
        }}
        onBlur={() => { if (skipBlur.current) { skipBlur.current = false; return; } commit(); }}
        placeholder={t('common.tokens')}
        style={{
          width: 84, padding: '2px 4px', background: 'var(--cth-paper-100)', border: 'none',
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', fontFamily: 'var(--cth-font-mono)',
          fontSize: 11, color: 'var(--cth-ink-900)', outline: 'none'
        }}
      />
      <button
        onMouseDown={(e) => e.preventDefault()} onClick={commit} title={t('commandCenter.saveLimit')}
        style={{ flexShrink: 0, padding: '1px 5px', border: 'none', cursor: 'pointer', background: 'var(--cth-mint)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontSize: 11, color: 'var(--cth-ink-900)' }}
      >✓</button>
    </span>
  );
}

// ─── Activity tab — hive event log + board ───────────────────────────────────

interface LogEntry { ts?: number; kind?: string; [k: string]: unknown }

function ActivityTab() {
  const { t } = useTranslation();
  const [log, setLog] = useState<LogEntry[]>([]);
  const [board, setBoard] = useState('');
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    const refresh = async () => {
      try { setLog((await window.cth.hiveLog(60)) as LogEntry[]); } catch { /* noop */ }
      try { setBoard(await window.cth.hiveBoard()); } catch { /* noop */ }
    };
    refresh();
    timer.current = setInterval(refresh, 3000);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, []);

  const fmt = (e: LogEntry): string => {
    switch (e.kind) {
      case 'spawn': return t('commandCenter.logSpawn', { name: e.name ?? e.agentId });
      case 'message': return t('commandCenter.logMessage', { from: e.from, to: e.to, subject: e.subject || e.act });
      case 'drain': return t('commandCenter.logDrain', { agent: e.agentId, count: e.count });
      case 'escalate': return t('commandCenter.logEscalate', { subject: e.subject ?? '' });
      case 'approval': return e.approve ? t('commandCenter.logApprovalGranted') : t('commandCenter.logApprovalDenied');
      default: return JSON.stringify(e);
    }
  };

  return (
    <Scroll>
      <Section title={t('commandCenter.activity')}>
        {log.length === 0 && <Muted>{t('commandCenter.nothingYet')}</Muted>}
        {[...log].reverse().map((e, i) => (
          <div key={i} style={{ fontSize: 12, color: 'var(--cth-ink-700)', padding: '2px 0', display: 'flex', gap: 6 }}>
            <span style={{ color: 'var(--cth-ink-300)', flexShrink: 0 }}>{e.kind ?? '·'}</span>
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fmt(e)}</span>
          </div>
        ))}
      </Section>

      <Section title={t('commandCenter.board')}>
        <Pre>{board || t('commandCenter.boardEmpty')}</Pre>
      </Section>
    </Scroll>
  );
}


// ─── small shared bits ───────────────────────────────────────────────────────

function Scroll({ children }: { children: React.ReactNode }) {
  // minWidth:0 + overflowX:hidden keep wide children (native selects, long paths,
  // budget rows) from forcing a horizontal scrollbar in the narrow sidebar — they
  // wrap/shrink instead. Vertical scroll stays.
  return <div style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', padding: 10, background: 'var(--cth-paper-200)' }}>{children}</div>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ fontFamily: 'var(--cth-font-display)', fontSize: 9, lineHeight: '12px', color: 'var(--cth-ink-500)', marginBottom: 6 }}>{title}</div>
      {children}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, textAlign: 'center', color: 'var(--cth-ink-700)', fontSize: 13, background: 'var(--cth-paper-200)' }}>
      {children}
    </div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{children}</div>;
}

function Pre({ children }: { children: React.ReactNode }) {
  const rtl = useRtl();
  return (
    <pre style={{
      margin: '6px 0 0', padding: 8, maxHeight: 200, overflow: 'auto',
      background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
      fontFamily: 'var(--cth-font-mono)', fontSize: 12, lineHeight: '16px',
      color: 'var(--cth-ink-900)', whiteSpace: 'pre-wrap', wordBreak: 'break-word'
    }} dir={rtl ? 'auto' : undefined}>{children}</pre>
  );
}

const textareaStyle: React.CSSProperties = {
  flex: 1, width: '100%', resize: 'none', padding: '6px 8px',
  background: 'var(--cth-paper-100)', border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  fontFamily: 'var(--cth-font-mono)', fontSize: 12, lineHeight: '17px',
  color: 'var(--cth-ink-900)', outline: 'none', boxSizing: 'border-box'
};

function Select({ value, onChange, disabled, children }: {
  value: string; onChange: (v: string) => void; disabled?: boolean; children: React.ReactNode;
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      style={{
        padding: '3px 6px', background: 'var(--cth-paper-100)',
        border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
        fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)', cursor: 'pointer',
        // Never let a long option name push the sidebar wider than it is.
        minWidth: 0, maxWidth: '100%'
      }}
    >{children}</select>
  );
}
