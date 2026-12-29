import { createRoot } from 'react-dom/client';
import i18n from '@/i18n';
import { OpportunitiesTab } from '@/components/OpportunitiesTab';
import { opportunityViews, type Opportunity, type OpportunityStep } from '@shared/opportunities';
const q = new URLSearchParams(location.search);
const TODAY = '2027-01-10';
const opp = (id: string, title: string, closes: string, steps: string[], extra: Partial<Opportunity> = {}): Opportunity => ({ id, title, closes, steps, createdAt: '', history: [], ...extra });
const steps: OpportunityStep[] = [
  { id: 's1', title: 'Take five gameplay screenshots', owner: 'human', due: '2027-01-08' },
  { id: 's2', title: 'Finish the store page', owner: 'camp', due: '2027-01-14', cardId: 'c1' },
  { id: 's3', title: 'Write the budget and get two quotes from suppliers who can deliver before the end of the quarter', owner: 'human', due: '2027-01-12' },
  { id: 's4', title: 'Gather the registration papers', owner: 'human', due: '2027-01-05', doneAt: 'x' },
  { id: 's5', title: 'Draft the talk outline', owner: 'camp', due: '2027-02-20', cardId: 'c2' },
  { id: 's6', title: 'Pick the team', owner: 'human', due: '2027-01-20' }
];
const state = { steps, notified: [], opportunities: [
  opp('a', 'Winter showcase', '2027-01-20', ['s1', 's2'], { url: 'https://example.com', kind: 'festival', project: 'Demo', notes: 'May close early. Needs a press kit link.' }),
  opp('b', 'Regional small-business equipment grant, second application round of the year', '2027-01-31', ['s4', 's3'], { kind: 'grant' }),
  opp('c', 'Conference talk', '2027-03-15', ['s5']),
  { ...opp('f', 'Snow sculpture festival', '', ['s6'], { url: 'https://example.com/snow', kind: 'festival', notes: 'The organizer publishes no closing date.' }), closes: undefined, decideBy: '2027-01-25' },
  opp('d', 'Domain renewal', '2027-01-02', []),
  opp('e', 'Autumn fair', '2026-10-01', [], { outcome: { kind: 'submitted', proof: 'Confirmation 4411', at: '', by: 'human' } }),
  opp('g', 'Spring open call', '2026-09-15', [], { outcome: { kind: 'submitted', at: '', by: 'human' } })
] };
const cards = [{ id: 'c1', status: 'todo', assignee: 'w' }, { id: 'c2', status: 'doing', assignee: 'w' }];
const stub: Record<string, unknown> = { hiveOpportunities: async () => ({ ok: true, views: opportunityViews(state, cards, TODAY) }) };
(window as any).cth = new Proxy(stub, { get: (t, k: string) => k in t ? t[k] : (k.startsWith('on') ? () => () => {} : async () => null) });
if (q.get('dark')) document.documentElement.dataset.cthTheme = 'dark';
if (q.get('lang')) { void i18n.changeLanguage(q.get('lang')!); document.documentElement.dir = q.get('lang') === 'ar' ? 'rtl' : 'ltr'; }
createRoot(document.getElementById('root')!).render(<div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--cth-cream-50)' }}><OpportunitiesTab /></div>);
const open = q.get('open');
const press = (match: (b: HTMLButtonElement) => boolean) => () => [...document.querySelectorAll('button')].find(match)?.click();
if (open) setTimeout(press((b) => !!b.textContent?.includes(open)), 1000);
// &edit=<step or entry>: the step's pencil, or the entry's Edit link. &submit=1: the proof box.
const editStep = q.get('edit');
if (editStep) setTimeout(press((b) => (editStep === 'entry' ? b.textContent === 'Edit' : !!b.getAttribute('aria-label')?.includes(editStep))), 1500);
if (q.get('related')) setTimeout(press((b) => b.textContent === i18n.t('opportunities.startRelated')), 1500);
if (q.get('submit')) setTimeout(press((b) => b.textContent === 'Mark submitted'), 1500);
