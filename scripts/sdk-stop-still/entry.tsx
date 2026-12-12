import { renderToStaticMarkup } from 'react-dom/server';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en.json';
import { AgentCard } from '@/components/AgentCard';
import { PixelButton } from '@/components/PixelButton';

i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const noop = (): void => {};
// The strip's working headless card with its Stop button, as AgentStrip renders them.
console.log(renderToStaticMarkup(
  <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: 12 }} data-sdk-card="1">
    <AgentCard name="Grookey the Magnificent" character="squirtle" accent="lime" status="working" badgeLabel="SDK" badgeTitle={i18n.t('sdkAgent.working')}
      project="PokeCamp" action="Edit: AgentStrip.tsx · turn 4" progress={3} contextTokens={420000} contextLimit={1000000} doingCount={1} cardName="Stop control"
      onTaskNoteClick={noop} onEditNote={noop} modelLabel="Sonnet 5.5" note="" />
    <PixelButton variant="secondary" size="sm" onClick={noop}>{i18n.t('sdkAgent.stop')}</PixelButton>
  </div>
));
