import { renderToStaticMarkup } from 'react-dom/server';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en.json';
import { AgentCard } from '@/components/AgentCard';
import { AgentStrip } from '@/components/AgentStrip';
import { useStore, type Agent } from '@/store/store';

// The full i18n bootstrap pulls browser-only code, so the still initialises just the English resources.
i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });

// The strip's headless cards at every SDK badge label, for a short and a long agent name.
const NAMES = ['Squirtle', 'Wrenchwattle Astra r2'];
const LABELS = ['sdkAgent.working', 'sdkAgent.idle', 'sdkAgent.stalled'] as const;
const ACTIONS = ['last wake: done · backlog-w57k · 3 turns · $0.42', 'Bash: npm run typecheck:node · turn 3'];
// The real strip passes onRename to every card, so its names render in AgentNameEditor, not the plain span.
const stripAgent = (id: string, name: string): Agent => ({
  id, name, character: 'squirtle', accent: 'sky', description: '', project: 'PokeCamp', tmuxTarget: '', cwd: '',
  status: 'working', action: 'Bash: npm run typecheck:node', progress: 0
} as Agent);
// A server render reads the store's initial state (one shared object), so seed that.
Object.assign(useStore.getInitialState(), { agents: NAMES.map((name, i) => stripAgent(`strip-${i}`, name)) });
console.log(renderToStaticMarkup(
  <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 12 }}>
    <div data-real-strip="1" style={{ width: 520 }}><AgentStrip /></div>
    {LABELS.map((key, i) => (
      <div key={key} style={{ display: 'flex', gap: 12 }}>
        {NAMES.map((name) => (
          <div key={name} data-strip-card="1" style={{ width: 220, flexShrink: 0 }}>
            <AgentCard name={name} character="squirtle" accent="sky" status={key === 'sdkAgent.idle' ? 'dormant' : 'working'}
              badgeLabel={i18n.t('sdkAgent.badge')} badgeTitle={i18n.t(key)} project="PokeCamp" action={ACTIONS[key === 'sdkAgent.idle' ? 0 : 1]} progress={0} />
          </div>
        ))}
      </div>
    ))}
  </div>
));
