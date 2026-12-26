import React from 'react';
import { useTranslation } from 'react-i18next';
import type { HarnessConfig } from '@/store/config';
import { useStore, type Agent } from '@/store/store';
import { inferAgentProvider, providerPreset, type AgentProvider } from '@shared/agentProvider';
import { DEFAULT_WORKER_COMPACT_AT, MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT, honorsCompactAt, limitRows, type ContextLimitKey } from '@shared/autoCompact';
import { PICHU_COMPACT_AT, PICHU_ID, PICHU_NAME } from '@shared/bossLane';
import { hasExactBossBudget } from '@shared/contextPressure';
import { CompactAtInput } from './CompactAtInput';

const INPUT_WIDTH = 96;
const note = { fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-500)' } as const;
const head = { fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px', color: 'var(--cth-ink-500)', textTransform: 'uppercase' } as const;
const k = (tokens: number): string => `${tokens / 1000}k`;

function Row({ name, hint, children }: { name: string; hint: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, lineHeight: '20px' }}>
      <span style={{ width: 160, flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--cth-ink-900)' }} title={name}>{name}</span>
      {children}
      <span style={{ ...note, minWidth: 0 }}>{hint}</span>
    </div>
  );
}

/** Every compaction point in one place: the three class defaults, then one override per agent. The overrides are
 *  config.agentAutoCompactAt, the same values the Command Center rows edit. */
export function ContextLimitsSection({ config }: { config: HarnessConfig }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const dormant = useStore((s) => s.restorableAgents);
  const rule = config.contextTrigger?.compact;
  const budget = rule && hasExactBossBudget(rule) ? rule.bossMinContextTokens : undefined;
  const pichu = config.contextLimits?.pichu;
  const workers = config.contextLimits?.workers;
  const overrides = config.agentAutoCompactAt ?? {};
  const cliDefault = t('settings.context.cliDefault');

  /** The engine the agent's next session launches on. Pikachu's is the saved boss engine, not the live one. */
  const providerOf = (a: Partial<Pick<Agent, 'isGod' | 'provider' | 'command'>>): AgentProvider =>
    (a.isGod && config.godProvider) || inferAgentProvider(a.command, a.provider);
  const ignoredRow = (key: string, name: string, provider: AgentProvider) =>
    <Row key={key} name={name} hint={t('settings.context.ignored', { provider: providerPreset(provider).label })}>{null}</Row>;
  const boss = [...agents, ...dormant].find((a) => a.isGod);

  // `provider` is set on the one-agent classes; workers mix engines, so their own rows below say it.
  const classes: Array<{ key: ContextLimitKey; name: string; value: number | undefined; fallback: number | undefined; provider?: AgentProvider }> = [
    { key: 'pikachu', name: boss?.name ?? 'Pikachu', value: budget, fallback: undefined, provider: providerOf(boss ?? { isGod: true }) },
    { key: 'pichu', name: PICHU_NAME, value: pichu, fallback: PICHU_COMPACT_AT,
      provider: providerOf([...agents, ...dormant].find((a) => a.id === PICHU_ID) ?? {}) },
    { key: 'workers', name: t('settings.context.workers'), value: workers, fallback: DEFAULT_WORKER_COMPACT_AT }
  ];

  const rows: Array<Pick<Agent, 'id' | 'name' | 'isGod' | 'provider' | 'command'>> = limitRows(agents, dormant, overrides,
    (a) => !!a.isGod || a.id === PICHU_ID);

  /** What an agent with no override gets; the same order the launch applies (workerLaunch.contextLaunch). */
  const defaultFor = (a: (typeof rows)[number], provider: string): number | undefined => {
    if (a.isGod) return rule?.enabled ? budget : undefined;
    if (a.id === PICHU_ID) return pichu ?? PICHU_COMPACT_AT;
    return provider === 'claude' ? workers ?? DEFAULT_WORKER_COMPACT_AT : undefined;
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={head}>{t('settings.context.title')}</div>
      <div style={note}>{t('settings.context.desc', { min: k(MIN_AUTO_COMPACT_AT), max: k(MAX_AUTO_COMPACT_AT) })}</div>
      <div style={note}>{t('settings.context.effect')}</div>

      <div style={{ ...head, marginTop: 8 }}>{t('settings.context.defaults')}</div>
      {classes.map((c) => c.provider && !honorsCompactAt(c.provider) ? ignoredRow(c.key, c.name, c.provider) : (
        <Row key={c.key} name={c.name} hint={
          c.key === 'pikachu' ? (rule?.enabled ? t('settings.context.pikachuHint') : t('settings.context.pikachuOff'))
            : t(c.key === 'pichu' ? 'settings.context.pichuHint' : 'settings.context.workersHint', { value: k(c.fallback!) })
        }>
          <CompactAtInput
            width={INPUT_WIDTH}
            value={c.value}
            placeholder={c.fallback === undefined ? cliDefault : String(c.fallback / 1000)}
            label={c.name}
            onCommit={(tokens) => { void window.cth.setContextLimit(c.key, tokens).catch(() => { /* the field keeps the saved value */ }); }}
          />
          <span style={note}>k</span>
        </Row>
      ))}

      <div style={{ ...head, marginTop: 8 }}>{t('settings.context.overrides')}</div>
      {rows.map((a) => {
        const provider = providerOf(a);
        if (!honorsCompactAt(provider)) return ignoredRow(a.id, a.name, provider);
        const fallback = defaultFor(a, provider);
        const shownDefault = fallback === undefined ? cliDefault : k(fallback);
        return (
          <Row key={a.id} name={a.name} hint={overrides[a.id] !== undefined
            ? t('settings.context.overridden', { value: shownDefault })
            : fallback === undefined ? t('settings.context.usesCliDefault') : t('settings.context.usesDefault', { value: shownDefault })}>
            <CompactAtInput
              width={INPUT_WIDTH}
              value={overrides[a.id]}
              placeholder={fallback === undefined ? cliDefault : String(fallback / 1000)}
              label={a.name}
              onCommit={(tokens) => { void window.cth.setAgentAutoCompactAt(a.id, tokens).catch(() => { /* the field keeps the saved value */ }); }}
            />
            <span style={note}>k</span>
          </Row>
        );
      })}
    </div>
  );
}
