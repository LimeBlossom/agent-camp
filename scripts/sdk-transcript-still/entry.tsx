import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en.json';
import { SdkTranscriptView } from '@/components/SdkTranscriptView';
import { SdkTranscriptBuffer, SDK_TRANSCRIPT_MAX_ENTRIES, SDK_TRANSCRIPT_TEXT_MAX } from '@shared/sdkTranscript';

i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
const LONG_TOOL = 'mcp__camp_helper__run_with_a_very_long_tool_name_that_has_no_break_opportunity_at_all_x';
const UNBROKEN = 'x'.repeat(SDK_TRANSCRIPT_TEXT_MAX * 2);
const buf = new SdkTranscriptBuffer();
const typical = new URLSearchParams(location.search).get('mode') === 'typical';
if (typical) {
  const T = (text: string) => buf.append('a', { t: 'text', text }, 0);
  const U = (name: string, detail: string) => buf.append('a', { t: 'tool', name, detail }, 0);
  const R = (text: string, isError = false) => buf.append('a', { t: 'result', text, isError }, 0);
  T('Reading the card and the inbox before touching anything.');
  U('Read', '/srv/hive/agents/worker/my-tasks.md');
  R('# My tasks\n- task-2031 (doing): SDK worker parity');
  U('Grep', 'SdkTranscriptView src/renderer');
  R('src/renderer/src/components/AgentDetailPanel.tsx:431');
  T('The view is mounted in the detail panel. Running the focused test next.');
  U('Bash', 'node --test test/sdk-transcript.test.cjs');
  R('tests 6, pass 6, fail 0');
  U('Bash', 'npx tsc --noEmit');
  R("src/main/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.", true);
  T('One type error left; fixing it and rerunning.');
}
for (let i = 0; !typical && i < SDK_TRANSCRIPT_MAX_ENTRIES; i++) {
  const k = i % 4;
  if (k === 0) buf.append('a', { t: 'text', text: 'Reading the card then running the suite. ' + 'word '.repeat(300) }, i);
  else if (k === 1) buf.append('a', { t: 'tool', name: LONG_TOOL, detail: '/srv/very/long/path/' + 'segment/'.repeat(40) + 'file.ts' }, i);
  else if (k === 2) buf.append('a', { t: 'result', text: UNBROKEN, isError: false }, i);
  else buf.append('a', { t: 'result', text: 'Error: ' + 'stack frame at foo (bar.ts:1:1)\n'.repeat(60), isError: true }, i);
}
(window as any).cth = { agentSdkTranscript: async () => buf.entries('a') };
const widthPx = Number(new URLSearchParams(location.search).get('w')) || 420;
createRoot(document.getElementById('root')!).render(
  <div id="panel" style={{ width: widthPx, padding: 12, boxSizing: 'border-box', background: 'var(--cth-cream-100)' }}>
    <SdkTranscriptView agentId="a" active={false} />
  </div>
);
