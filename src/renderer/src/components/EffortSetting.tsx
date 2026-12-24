import { type CSSProperties } from 'react';
import { DEFAULT_EFFORT, EFFORT_LEVELS, isEffortLevel } from '@shared/effort';
import type { HarnessConfig } from '@/store/config';

const headStyle: CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase', marginBottom: 2
};

/** Settings > Agents & Models: the one camp-wide reasoning effort (shared/effort.ts). Saves at once
 *  and applies from each agent's next session; a card or step can override it on the card. */
export function EffortSetting({ config }: { config: HarnessConfig }) {
  const effort = isEffortLevel(config.effort) ? config.effort : DEFAULT_EFFORT;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }} data-testid="effort-setting">
      <div style={headStyle}>Effort</div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--cth-ink-700)' }}>
        Reasoning effort for every agent
        <select
          value={effort}
          onChange={(e) => { if (isEffortLevel(e.target.value)) void window.cth.updateConfig({ effort: e.target.value }); }}
        >
          {EFFORT_LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
      </label>
      <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
        Applies from each agent's next session. Antigravity models use the highest level they have at or below this.
      </span>
    </div>
  );
}
