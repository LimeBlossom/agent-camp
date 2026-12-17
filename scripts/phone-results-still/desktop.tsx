import { createRoot } from 'react-dom/client';
import '@/i18n';
import { ResultsTab } from '@/components/ResultsTab';
const q = new URLSearchParams(location.search);
const LONG = 'Shipped on tepig/camp-phone-results-actions. ' + 'Phone Results rows now carry Reopen, Make follow-up card and Reply, and all three call the same hive functions the desktop uses, so there is one code path. '.repeat(4);
const tasks = [
  { id: 'camp-phone-results-actions', title: 'Phone Results tab: Reopen card, Make follow-up card and Reply on each result', status: 'done', project: 'PokeCamp', results: [{ text: LONG, label: 'check', at: '2026-12-16T07:40:00.000Z' }] },
  { id: 'task-20261215-short', title: 'Short answer', status: 'done', project: 'PokeCamp', results: [{ text: 'Yes, merge it.', label: 'answer', at: '2026-12-16T06:10:00.000Z', seenAt: '2026-12-16T06:11:00.000Z' }] }
];
const stub: Record<string, unknown> = { hiveTasks: async () => ({ tasks }) };
(window as any).cth = new Proxy(stub, { get: (t, k: string) => k in t ? t[k] : (k.startsWith('on') ? () => () => {} : async () => null) });
createRoot(document.getElementById('root')!).render(<div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column' }}><ResultsTab /></div>);
const open = q.get('open');
if (open) setTimeout(() => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim() === open);
  b?.click();
}, 1000);
