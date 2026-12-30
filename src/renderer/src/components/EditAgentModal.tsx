import { useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_CODEX_SANDBOX, normalizeCodexSandbox } from '@shared/codexSandbox';
import { cleanExtraDirs } from '@shared/workspace';
import { waitingRename, type QueuedRename } from '@shared/agentRenameId';
import { agentMcpSupported } from '@shared/agentMcp';
import { entryExclusion, entryLabel, type AgentModelEntry } from '@shared/modelBalance';
import { AGENT_TIERS, TIER_LABEL, agentTierOf, parseModelTiers, resolveAgentWalk, walkStepLabel, type Tier } from '@shared/modelTiers';
import { noSonnetWork } from '@shared/noSonnet';
import { tierEntryText } from './ModelTiersEditor';
import { WithQueuedPin } from './QueuedPin';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { SpritePortrait } from './SpritePortrait';
import { useStore, type Agent } from '@/store/store';
import { isDurableRole } from '@shared/agentRole';
import { useActiveCast } from '@/scene/office/activeCast';
import { type AccentColorName } from '@/design/tokens';
import { type HarnessConfig, inferAgentProvider } from '@/store/config';

const ACCENTS: AccentColorName[] = ['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach'];

export interface EditAgentModalProps {
  agent: Agent;
  onClose: () => void;
}

/**
 * Compact post-hire editor for Identity / Model tier / Workspace / Description.
 * The engine (provider, model, effort, Codex sandbox) is not edited here: a fresh
 * start picks it from the camp tier walk. Save only patches the durable roster
 * via updateAgent; for a dormant agent that is its restorable entry, which the
 * next wake or Start spawns from.
 */
export function EditAgentModal({ agent, onClose }: EditAgentModalProps) {
  const updateAgent = useStore((s) => s.updateAgent);
  // A dormant agent has no session to restart, so the restart-now pointers below do not apply.
  const dormant = useStore((s) => !s.agents.some((a) => a.id === agent.id) && s.restorableAgents.some((a) => a.id === agent.id));
  const { t } = useTranslation();
  const [config, setConfig] = useState<HarnessConfig | null>(null);

  const [name, setName] = useState(agent.name);
  const cast = useActiveCast();
  const [character, setCharacter] = useState<string>(agent.character);
  const [accent, setAccent] = useState<AccentColorName>(agent.accent);
  const [description, setDescription] = useState(agent.description);
  const [keepRunning, setKeepRunning] = useState(agent.keepRunning === true);
  // Read-only engine facts: they decide Blender MCP support, the default tier and
  // which tier entries the balancer rules out. The Boss's engine lives in config.
  const provider = agent.isGod && config?.godProvider ? config.godProvider : inferAgentProvider(agent.command, agent.provider);
  const model = agent.isGod && config ? config.godModel : agent.model;
  // Codex sandbox level lives on the hive registry entry (see shared/codexSandbox.ts).
  const [sandbox, setSandbox] = useState<string>(DEFAULT_CODEX_SANDBOX);
  const [sandboxStored, setSandboxStored] = useState(false);
  useEffect(() => {
    void window.cth.getCodexSandbox(agent.id)
      .then((sb) => { setSandbox(normalizeCodexSandbox(sb?.level)); setSandboxStored(sb?.stored === true); })
      .catch(() => { setSandbox(DEFAULT_CODEX_SANDBOX); setSandboxStored(false); });
  }, [agent.id]);
  // The camp tier a fresh start walks from; undefined = the tier holding the current engine.
  // The Boss's tier and pin live in config (its boot reads config, not the roster).
  const [tier, setTier] = useState<Tier | undefined>(agent.isGod ? undefined : agent.tier);
  // Workspace: the folder comes from the roster (it is what a restart spawns into); the
  // extra folders and the Unity flag live on the hive registry entry.
  const [cwd, setCwd] = useState(agent.cwd);
  const [extraDirs, setExtraDirs] = useState('');
  const [unity, setUnity] = useState(false);
  const [blender, setBlender] = useState(false);
  const [queued, setQueued] = useState<QueuedRename | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setCwd(agent.cwd);
    void window.cth.getWorkspace(agent.id).then((ws) => {
      setExtraDirs(ws ? ws.extraDirs.join('\n') : '');
      setUnity(ws?.unity === true);
      setBlender(ws?.mcp?.blender === true);
      setQueued(ws?.queuedRename ?? null);
    }).catch(() => { setQueued(null); setExtraDirs(''); setUnity(false); setBlender(false); });
  }, [agent.id]);

  const pickFolder = async (apply: (path: string) => void) => {
    setError(undefined);
    const res = await window.cth.chooseFolder();
    if (res.ok) apply(res.path);
    else if (res.error !== 'cancelled') setError(res.error);
  };

  useEffect(() => {
    void window.cth.getConfig().then((c) => {
      setConfig(c);
      if (agent.isGod) setTier(c.godTier);
    }).catch(() => setConfig(null));
    const off = window.cth.onConfigChanged?.((c) => {
      setConfig(c);
      if (agent.isGod) setTier(c.godTier);
    });
    return () => { off?.(); };
  }, [agent.isGod]);

  // Keep form in sync when the selected agent changes while the modal is open.
  useEffect(() => {
    setName(agent.name);
    setCharacter(agent.character);
    setAccent(agent.accent);
    setDescription(agent.description);
    setKeepRunning(agent.keepRunning === true);
    if (!agent.isGod) setTier(agent.tier);
  }, [agent.id]);

  // Reflect live Boss `agent-config` updates if the modal is already open on this worker.
  useEffect(() => {
    if (agent.isGod) return;
    setTier(agent.tier);
  }, [agent.isGod, agent.tier]);

  // What the balancer would rule out, from the form as it stands (unsaved toggles count).
  const placement = {
    unity,
    extraDirs: cleanExtraDirs(extraDirs).length,
    codexSandbox: config?.agentSandbox === true && (provider === 'codex' || sandboxStored) ? normalizeCodexSandbox(sandbox) : undefined,
    isGod: !!agent.isGod
  };
  const campTiers = parseModelTiers(config?.modelTiers);
  const shownTier = agentTierOf(tier, campTiers, { provider, model });
  const walk = resolveAgentWalk({ tiers: campTiers, agentTier: shownTier, isGod: agent.isGod, nowMs: 0, noSonnet: agent.isGod ? undefined : noSonnetWork({ role: agent.description }), exclusion: (e) => entryExclusion(e, placement) });
  const walkText = Array.from({ length: walk.tiers.length }, (_, i) => walkStepLabel(walk, i)).join(' → ');
  const pin: AgentModelEntry | undefined = agent.isGod ? config?.godPin : agent.pin;
  // Pinnable entries: what this agent's walk would use, deduped, the balancer's exclusions removed.
  const pinChoices: AgentModelEntry[] = [];
  for (const tr of walk.tiers) {
    const entries = tr === 'strong' && walk.mediumFallback ? [walk.mediumFallback] : campTiers[tr];
    for (const e of entries) {
      if (entryExclusion(e, placement)) continue;
      if (pinChoices.some((c) => c.provider === e.provider && c.model === e.model)) continue;
      pinChoices.push(e);
    }
  }
  const pinKey = (e: AgentModelEntry) => `${e.provider}:${e.model ?? ''}`;
  const pinExclusion = pin ? entryExclusion(pin, placement) : undefined;

  const renameNotice = waitingRename(agent, { name, character }, queued);
  const cancelRename = async () => {
    setError(undefined);
    const undone = await window.cth.hiveCancelRename(agent.id).catch((e: unknown) => ({ ok: false, error: String(e) }));
    if (!undone.ok) { setError(undone.error ?? 'Could not cancel the rename'); return; }
    setQueued(null);
    setName(agent.name);
  };

  const save = async () => {
    if (saving) return;
    setError(undefined);
    const nextCwd = cwd.trim();
    const cwdChanged = nextCwd !== agent.cwd;
    setSaving(true);
    const ws = await window.cth.setWorkspace(agent.id, {
      ...(cwdChanged ? { cwd: nextCwd } : {}),
      extraDirs: cleanExtraDirs(extraDirs),
      unity,
      ...(agentMcpSupported(provider) ? { mcp: { blender } } : {})
    }).catch((e: unknown) => ({ ok: false as const, error: String(e), cwd: undefined }));
    if (!ws.ok) { setSaving(false); setError(ws.error ?? 'Could not save the workspace'); return; }
    const trimmedName = name.trim() || agent.name;
    const trimmedDescription = description.trim() || 'a fresh harness';
    // The floor re-reads name and role from the hive registry on every registry change, so a roster-only edit reverts.
    let waits = false;
    if (trimmedName !== agent.name) {
      const renamed = await useStore.getState().renameAgent(agent.id, trimmedName, character !== agent.character ? character : undefined);
      if (!renamed.ok) { setSaving(false); setError(renamed.error ?? 'Could not rename the agent'); return; }
      waits = renamed.queued === true;
    }
    if (trimmedDescription !== agent.description && isDurableRole(trimmedDescription)) {
      const role = await window.cth.hivePatchAgentRole(agent.id, trimmedDescription).catch((e: unknown) => ({ ok: false, error: String(e) }));
      if (!role.ok) { setSaving(false); setError(role.error ?? 'Could not save the role'); return; }
    }
    if (agent.isGod && tier) void window.cth.updateConfig({ godTier: tier });

    updateAgent(agent.id, {
      // A queued rename changes both at the next restart, together with the id.
      ...(waits ? {} : { name: trimmedName, character }),
      accent,
      description: trimmedDescription,
      ...(agent.isGod ? {} : { keepRunning: keepRunning || undefined }),
      // A worktree belongs to the old folder's repo; restart would prefer it over cwd.
      ...(cwdChanged ? { cwd: ws.cwd ?? nextCwd, worktreePath: undefined } : {})
    });
    setSaving(false);
    onClose();
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0,
        background: 'rgba(26, 19, 32, 0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        zIndex: 500
      }}
    >
      {/* Same box as Add Agent (940 / 95vw / 86vh). They are the two halves of
          one job — describe an agent — and a tall narrow dialog next to a wide
          one reads as two unrelated screens. */}
      <div onClick={(e) => e.stopPropagation()} style={{ width: 940, maxWidth: '95vw' }}>
        <PixelPanel variant="dialog" title="EDIT AGENT" style={{ padding: 16 }} noPadding>
          <div style={{
            display: 'flex', flexDirection: 'column', gap: 14,
            padding: 16, maxHeight: '86vh', overflowY: 'auto'
          }}>
            {/* Two columns so the extra width is used rather than padded.
                Identity, Model tier and Workspace are short field lists; Briefing
                holds the description on the other side. minHeight keeps the dialog from
                collapsing into a wide thin strip on a small form. */}
            <div style={{
              display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
              gap: 16, alignItems: 'start', minHeight: 260, flexShrink: 0
            }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
            <Section label="Identity" hint="name · character · color">
              <Row label="Name" plain>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Stanley"
                  aria-label="Name"
                  style={inputStyle}
                  autoFocus
                />
                {renameNotice && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }} data-testid="agent-rename-queued">
                    <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>
                      Renames at next restart, to {renameNotice.name}{renameNotice.character ? `, character ${renameNotice.character}` : ''}
                    </span>
                    {queued && <button type="button" onClick={() => void cancelRename()} style={chipStyle(false, accent)}>cancel rename</button>}
                  </div>
                )}
              </Row>

              <Row label="Character">
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {cast.members.map((c) => {
                    const active = character === c.name;
                    return (
                      <button
                        key={c.name}
                        type="button"
                        onClick={() => { setCharacter(c.name); setName(c.displayName); }}
                        title={c.blurb}
                        style={{
                          padding: 4,
                          background: active ? `var(--cth-${accent}-light)` : 'var(--cth-cream-100)',
                          boxShadow: active
                            ? 'inset 0 0 0 1.5px var(--cth-ink-500)'
                            : 'inset 0 0 0 1px var(--cth-ink-100)',
                          cursor: 'pointer', border: 'none', width: 52,
                          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2
                        }}
                      >
                        <div style={{
                          width: 40, height: 48,
                          display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
                          overflow: 'hidden'
                        }}>
                          <SpritePortrait character={c.name} scale={1.5} />
                        </div>
                        <span style={{ fontSize: 10, color: 'var(--cth-ink-700)' }}>{c.displayName}</span>
                      </button>
                    );
                  })}
                </div>
              </Row>

              <Row label="Color">
                <div style={{ display: 'flex', gap: 6 }}>
                  {ACCENTS.map((a) => (
                    <button
                      key={a}
                      type="button"
                      onClick={() => setAccent(a)}
                      title={a}
                      style={{
                        width: 28, height: 28,
                        background: `var(--cth-${a})`,
                        boxShadow: accent === a
                          ? 'inset 0 0 0 1.5px var(--cth-ink-500), 0 0 0 2px var(--cth-ink-900)'
                          : 'inset 0 0 0 1px var(--cth-ink-300)',
                        cursor: 'pointer', border: 'none'
                      }}
                    />
                  ))}
                </div>
              </Row>

              {!agent.isGod && !agent.isAssistant && (
                <Row label={t('editAgent.keepRunning')}>
                  <button
                    type="button"
                    onClick={() => setKeepRunning((k) => !k)}
                    title={t('editAgent.keepRunningTitle')}
                    style={{ ...chipStyle(keepRunning, accent), alignSelf: 'flex-start' }}
                  >
                    {keepRunning ? t('editAgent.keepRunningOn') : t('editAgent.keepRunningOff')}
                  </button>
                </Row>
              )}
            </Section>

            <Section label="Model tier" hint="tier · pin · next fresh start">
              <Row label="Model tier" plain>
                {agent.isGod ? (
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} data-testid="agent-tier">
                    {AGENT_TIERS.map((tr) => (
                      <button key={tr} type="button" onClick={() => setTier(tr)} style={chipStyle(shownTier === tr, accent)}>
                        {TIER_LABEL[tr]}
                      </button>
                    ))}
                  </div>
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--cth-ink-900)' }} data-testid="agent-tier-walk">
                    The card's difficulty picks the tier: easy Light, normal Medium, hard Strong. Next fresh start walks {walkText}.
                  </span>
                )}
                {agent.isGod && walk.widened && <span style={{ fontSize: 11, color: 'var(--cth-coral)' }}>{walk.widened}</span>}
              </Row>

              <Row label="Pin" plain>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }} data-testid="agent-pin">
                  <WithQueuedPin
                    agentId={agent.id} name={agent.name} pin={pin}
                    stored={pin && (
                      <span style={{ fontSize: 12, color: 'var(--cth-ink-900)', minWidth: 0, overflowWrap: 'anywhere' }}>
                        {tierEntryText(pin)}
                        {pinExclusion && <span style={{ color: 'var(--cth-coral)' }}> (not used: {pinExclusion})</span>}
                      </span>
                    )}
                    clear={(title) => (
                      <button type="button" onClick={() => void window.cth.clearAgentPin(agent.id)} title={title} style={chipStyle(false, accent)}>clear pin</button>
                    )}
                  >{(placeholder) => (<>
                    <select
                      value=""
                      disabled={pinChoices.length === 0}
                      onChange={(e) => {
                        const choice = pinChoices.find((c) => pinKey(c) === e.target.value);
                        if (choice) void window.cth.pinAgentModel(agent.id, { provider: choice.provider, ...(choice.model ? { model: choice.model } : {}) });
                      }}
                      style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 12, padding: '2px 4px', background: 'var(--cth-cream-100)', color: 'var(--cth-ink-900)', border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)' }}
                    >
                      <option value="">{placeholder}</option>
                      {pinChoices.map((c) => <option key={pinKey(c)} value={pinKey(c)}>{tierEntryText(c)}</option>)}
                    </select>
                  </>)}</WithQueuedPin>
                </div>
              </Row>
            </Section>

            <Section label="Workspace" hint="folder · extra folders · unity · next restart">
              <Row label="Folder">
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    value={cwd}
                    onChange={(e) => setCwd(e.target.value)}
                    placeholder="/absolute/path/to/project"
                    style={{ ...inputStyle, flex: 1, fontFamily: 'var(--cth-font-mono)', fontSize: 13 }}
                  />
                  <PixelButton variant="secondary" size="md" onClick={() => void pickFolder(setCwd)}>pick</PixelButton>
                </div>
              </Row>

              <Row label="Extra folders">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <textarea
                    value={extraDirs}
                    onChange={(e) => setExtraDirs(e.target.value)}
                    placeholder={'Also writable by its sandbox, one absolute path per line'}
                    rows={3}
                    style={{
                      fontFamily: 'var(--cth-font-mono, monospace)', fontSize: 12,
                      padding: 6, border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
                      background: 'var(--cth-cream-100)', color: 'var(--cth-ink-900)', resize: 'vertical'
                    }}
                  />
                  <div>
                    <PixelButton
                      variant="secondary"
                      size="sm"
                      onClick={() => void pickFolder((p) => setExtraDirs((cur) => cleanExtraDirs(`${cur}\n${p}`).join('\n')))}
                    >
                      add folder
                    </PixelButton>
                  </div>
                </div>
              </Row>

              <Row label="Unity">
                <button
                  type="button"
                  onClick={() => setUnity((u) => !u)}
                  title="Let this agent ask the harness to run Unity in batch mode (GPU, no window) on projects inside its folders"
                  style={{ ...chipStyle(unity, accent), alignSelf: 'flex-start' }}
                >
                  {unity ? 'on: may request batch Unity runs' : 'off'}
                </button>
              </Row>

              <Row label={t('editAgent.blenderMcp')}>
                <button
                  type="button"
                  disabled={!agentMcpSupported(provider)}
                  onClick={() => setBlender((b) => !b)}
                  title={agentMcpSupported(provider)
                    ? t('editAgent.blenderMcpTitle')
                    : provider === 'antigravity' ? t('editAgent.blenderMcpAgy') : t('editAgent.blenderMcpUnsupported')}
                  style={{
                    ...chipStyle(blender && agentMcpSupported(provider), accent),
                    alignSelf: 'flex-start',
                    ...(agentMcpSupported(provider) ? {} : { opacity: 0.5, cursor: 'not-allowed' })
                  }}
                >
                  {!agentMcpSupported(provider)
                    ? (provider === 'antigravity' ? t('editAgent.blenderMcpAgy') : t('editAgent.blenderMcpUnsupported'))
                    : blender ? t('editAgent.blenderMcpOn') : t('editAgent.blenderMcpOff')}
                </button>
              </Row>

              <span style={{ fontSize: 12, color: 'var(--cth-ink-500)', lineHeight: '16px' }}>
                {dormant
                  ? t('editAgent.dormantSaved', { name: agent.name })
                  : 'Workspace changes are saved for the next restart. Use Command Center → Floor to restart a live session into the new folder now.'}
              </span>
            </Section>

              </div>
              <div style={{ minWidth: 0 }}>
            <Section label="Briefing" hint="description">
              <Row label="Description">
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="what is this agent for"
                  style={inputStyle}
                />
              </Row>
            </Section>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', marginTop: 4 }}>
              <PixelButton variant="ghost" size="md" onClick={onClose}>cancel</PixelButton>
              <div style={{ flex: 1 }} />
              {error && <span style={{ fontSize: 12, color: 'var(--cth-coral)' }}>{error}</span>}
              <PixelButton variant="primary" size="md" onClick={() => void save()}>{saving ? 'saving…' : 'save changes'}</PixelButton>
            </div>
          </div>
        </PixelPanel>
      </div>
    </div>
  );
}

function chipStyle(active: boolean, accent: AccentColorName): CSSProperties {
  return {
    padding: '3px 8px 1px',
    background: active ? `var(--cth-${accent}-light)` : 'var(--cth-cream-100)',
    boxShadow: active ? 'inset 0 0 0 1.5px var(--cth-ink-500)' : 'inset 0 0 0 1px var(--cth-ink-100)',
    fontFamily: 'var(--cth-font-ui)', fontSize: 12,
    color: 'var(--cth-ink-900)', cursor: 'pointer', border: 'none'
  };
}

const inputStyle: CSSProperties = {
  width: '100%',
  padding: '6px 8px 4px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 16,
  color: 'var(--cth-ink-900)',
  outline: 'none',
  boxSizing: 'border-box'
};

function Section({
  label,
  hint,
  children
}: {
  label: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{
          fontFamily: 'var(--cth-font-display)',
          fontSize: 9, lineHeight: '12px',
          color: 'var(--cth-ink-900)',
          textTransform: 'uppercase'
        }}>{label}</span>
        <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>{hint}</span>
      </div>
      {children}
    </div>
  );
}

/** `plain` renders a div: a <label> forwards clicks on its text to its first control,
 *  which in a list of buttons means "move up". */
function Row({ label, children, plain }: { label: string; children: React.ReactNode; plain?: boolean }) {
  const Tag = plain ? 'div' : 'label';
  return (
    <Tag style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{
        fontFamily: 'var(--cth-font-display)',
        fontSize: 8, lineHeight: '12px',
        color: 'var(--cth-ink-700)',
        textTransform: 'uppercase'
      }}>{label}</span>
      {children}
    </Tag>
  );
}
