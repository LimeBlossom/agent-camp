import { renderToStaticMarkup } from 'react-dom/server';
import { PixelBadge } from '@/components/PixelBadge';
import { PixelButton } from '@/components/PixelButton';
import { AgentCardLink } from '@/components/AgentCardLink';

const card = {
  id: 'camp-agent-pane-card-link',
  title: 'Camp: agent detail pane links to the card the agent is working on, even when the title runs to an absurd length for a header',
  nickname: '', more: 1
};
function Header({ width, compact }: { width: number; compact: boolean }) {
  return (
    <div style={{ width, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', background: 'var(--cth-cream-100)', borderBottom: '1px solid var(--cth-ink-700)' }}>
      <div style={{ width: 32, height: 32, flexShrink: 0, background: 'var(--cth-ink-300)' }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 10, lineHeight: '14px', textTransform: 'uppercase' }}>Charmander</div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 1, minWidth: 0, overflow: 'hidden' }}>
          <PixelBadge status="working" />
          <span style={{ flex: '0 1 auto', minWidth: 0, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>claude-opus-5-5</span>
          <span style={{ flex: '0 100 auto', minWidth: 0, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>PokeCamp</span>
          <AgentCardLink card={card} onOpen={() => {}} />
        </div>
      </div>
      <PixelButton variant="secondary" size="sm">{compact ? 'E' : 'edit'}</PixelButton>
      <PixelButton variant="secondary" size="sm">{compact ? 'I' : 'IDE'}</PixelButton>
      <PixelButton variant="secondary" size="sm">open</PixelButton>
      <PixelButton variant="secondary" size="sm">X</PixelButton>
    </div>
  );
}
console.log(renderToStaticMarkup(<div><Header width={Number(process.env.W)} compact={process.env.W === '600'} /></div>));
