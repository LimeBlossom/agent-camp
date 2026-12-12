import { renderToStaticMarkup } from 'react-dom/server';
import { TaskDetail } from '@/components/TasksKanban';

const long = 'Which palette should the shop screen use? '.repeat(6) + '\n\n- **A** warm cream with coral accents\n- **B** cool lilac with mint accents\n- **C** high-contrast ink on paper\n- **D** keep the current look';
const task: any = {
  id: 'snip-demo', title: 'Camp: answer an open ask right on the task card', status: 'blocked', dependsOn: [], priority: 1,
  createdAt: '2026-11-30T13:00:00Z', assignee: 'w1',
  humanQA: [
    { q: 'Earlier question?', a: 'Yes, go ahead.', answeredAt: '2026-11-30T13:10:00Z' },
    { q: long, askedAt: '2026-11-30T13:20:00Z', answers: ['A', 'B', 'C', 'D'] },
    { q: 'Merge branch `bulbasaur/snip-demo` (head abc123) into lime/local? Say good to approve.', askedAt: '2026-11-30T13:25:00Z' }
  ]
};
console.log(renderToStaticMarkup(<TaskDetail task={task} all={[task]} onMove={() => {}} onAssign={() => {}} onClose={() => {}} />));
