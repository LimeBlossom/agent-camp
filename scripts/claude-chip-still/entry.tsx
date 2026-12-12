import { createRoot } from 'react-dom/client';
import { ClaudeLimitsChip } from '@/components/ClaudeLimitsChip';

createRoot(document.getElementById('root')!).render(<div style={{ padding: 8, background: 'var(--cth-cream-100)', display: 'inline-block' }}><ClaudeLimitsChip /></div>);
