import { renderToStaticMarkup } from 'react-dom/server';
import { QuitWarningModal } from '@/components/QuitWarningModal';

const names = ['Grookey', 'Charmander', 'Bulbasaur', 'Squirtle', 'Pikachu'];
const missing = names.map((name, i) => ({ id: name.toLowerCase(), name, silentSecAgo: 600 + i * 420, reason: 'no WRAP-UP-ACK yet' }));
const excused = [
  { id: 'scorbunny', name: 'Scorbunny', silentSecAgo: 3540, reason: 'frozen' },
  { id: 'snivy', name: 'Snivy', silentSecAgo: 2100, reason: 'idle, no doing card' }
];
console.log(renderToStaticMarkup(
  <QuitWarningModal ptyCount={8} closing={{ phase: 'progress', acked: 1, total: 6, missing, excused }}
    onCancel={() => {}} onConfirm={() => {}} onCloseWithout={() => {}} />
));
