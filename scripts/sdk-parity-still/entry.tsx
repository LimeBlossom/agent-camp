import { renderToStaticMarkup } from 'react-dom/server';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en.json';
import { AgentCard } from '@/components/AgentCard';
import { AgentCardLink } from '@/components/AgentCardLink';
import { PixelBadge } from '@/components/PixelBadge';

i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const LONG = 'SDK workers: reach UI parity with PTY workers in Camp (start: current card clickable from the bottom agent row)';
const card = { id: 'task-1891', title: LONG, nickname: '', more: 0 };
const noop = (): void => {};
console.log(renderToStaticMarkup(
  <div style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: 12 }}>
    <div style={{ display: 'flex', gap: 12 }}>
      <div><AgentCard name="Squirtle" character="squirtle" accent="sky" status="working" ptyId="pty-1" project="PokeCamp"
        action="Bash: npm test" progress={3} contextTokens={420000} contextLimit={1000000} doingCount={1} cardName="Queue input box"
        onTaskNoteClick={noop} onEditNote={noop} modelLabel="Opus 5.5" note="PTY note" /></div>
      <div data-sdk-card="1"><AgentCard name="Grookey the Magnificent" character="squirtle" accent="lime" status="working" badgeLabel="SDK" badgeTitle={i18n.t('sdkAgent.working')}
        project="PokeCamp" action="Edit: AgentStrip.tsx · turn 4" progress={3} contextTokens={420000} contextLimit={1000000} doingCount={1} cardName="SDK workers: reach UI parity with PTY workers"
        onTaskNoteClick={noop} onEditNote={noop} modelLabel="Sonnet 5.5" note="SDK note" /></div>
    </div>
    <div style={{ width: 520, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}><b>PTY</b><PixelBadge status="working" /><span>PokeCamp</span><AgentCardLink card={card} onOpen={noop} /></div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}><b>SDK</b><PixelBadge status="working" label={i18n.t('sdkAgent.working')} /><span>PokeCamp</span><AgentCardLink card={card} onOpen={noop} /></div>
    </div>
    <span hidden>{i18n.t('agentCard.contextNaTitle')}</span>
  </div>
));
