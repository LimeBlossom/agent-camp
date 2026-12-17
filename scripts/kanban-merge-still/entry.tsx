import { createRoot } from 'react-dom/client';
import { TasksKanban } from '@/components/TasksKanban';
const q = new URLSearchParams(location.search);
const n = Number(q.get('n') ?? 12);
const tasks: unknown[] = [];
const mk = (i: number, status: string, extra: object = {}) => ({ id: 'c' + status + i, title: 'task-2026121' + i + '-' + status + '-card-title', status, assignee: 'bulbasaur', createdAt: '2026-12-15T10:00:00.000Z', priority: 'medium', ...extra });
for (let i = 0; i < n; i++) tasks.push(mk(i, 'doing', { verifying: { branch: 'b' + i, since: '2026-12-15T10:00:00.000Z' } }));
for (let i = 0; i < 6; i++) { tasks.push(mk(i, 'todo')); tasks.push(mk(i, 'doing')); tasks.push(mk(i, 'done')); }
const chips = Array.from({ length: 14 }, (_, i) => ({ id: 'queued-card-' + i, branch: 'branch-' + i, passedOver: 1, nearStarved: i % 4 === 0 }));
const lanes = [
  { lane: 'camp', running: true, cards: 3, elapsedMin: 4, expectedMin: 10, run: 1, runsMax: 3, runElapsedMin: 4, fraction: 0.4, overrun: false, queue: chips },
  { lane: 'gt', running: true, cards: 2, elapsedMin: 6, expectedMin: null, run: null, runsMax: null, runElapsedMin: null, fraction: null, overrun: false, queue: chips.slice(0, 9) }
];
const stub: Record<string, unknown> = {
  hiveTasks: async () => ({ tasks }), hiveReviewWaits: async () => ({ byCard: {}, counts: {} }),
  hiveProjects: async () => [], hiveMergeProgress: async () => ({ lanes })
};
(window as any).cth = new Proxy(stub, { get: (t, k: string) => k in t ? t[k] : (k.startsWith('on') ? () => () => {} : async () => null) });
createRoot(document.getElementById('root')!).render(<div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column' }}><TasksKanban /></div>);

setTimeout(() => {
  const strip = document.querySelector('[data-testid="merge-progress"]') as HTMLElement;
  const col = strip.parentElement as HTMLElement;
  const list = strip.nextElementSibling as HTMLElement;
  const pre = document.createElement('pre'); pre.id = 'measure';
  pre.textContent = JSON.stringify({ columnH: col.clientHeight, columnScrollH: col.scrollHeight, stripH: strip.offsetHeight, listH: Math.round(list.getBoundingClientRect().height), stripFrac: +(strip.offsetHeight / col.clientHeight).toFixed(2) });
  document.body.appendChild(pre);
}, 1500);
