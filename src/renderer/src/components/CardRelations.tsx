import { cardRelationLines } from '@shared/cardRelations';
import type { HiveTask } from './TasksKanban';

export function CardRelations({ task, all }: { task: HiveTask; all: HiveTask[] }) {
  const lines = cardRelationLines(task, all);
  if (!lines.length) return null;
  return (
    <ul style={{
      listStyle: 'none', margin: 0, padding: '4px 0 4px 8px',
      borderInlineStart: '2px solid var(--cth-ink-300)', overflowWrap: 'anywhere',
      fontFamily: 'var(--cth-font-mono)', fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-700)'
    }}>
      {lines.map((line) => <li key={line} dir="auto">{line}</li>)}
    </ul>
  );
}
