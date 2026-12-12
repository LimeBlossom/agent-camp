import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en.json';
import { TasksKanban } from '@/components/TasksKanban';

// The still's board, handed in by run.cjs on window.__TASKS__; every other bridge call resolves to nothing.
declare global { interface Window { __TASKS__: unknown; cth: unknown } }
i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
window.cth = new Proxy({}, { get: (_t, k) => async () => (k === 'hiveTasks' ? { tasks: window.__TASKS__ } : []) });
createRoot(document.getElementById('root') as HTMLElement).render(<TasksKanban />);
