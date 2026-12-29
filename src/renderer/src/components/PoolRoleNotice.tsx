import type { ReactNode } from 'react';

/** The Add Agent form's pool notice: a role with no pool entry, and any ignored config values. Renders nothing when there is neither. */
export function PoolRoleNotice({ notice, tr }: { notice: { role?: string; bad: string[] }; tr: (key: string, vars?: Record<string, string>) => ReactNode }) {
  if (!notice.role && notice.bad.length === 0) return null;
  return (
    <div style={{
      padding: '6px 10px',
      background: 'var(--cth-lemon-light, #fdf3cf)',
      boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
      fontSize: 12,
      color: 'var(--cth-ink-900)',
      display: 'flex', flexDirection: 'column', gap: 2
    }}>
      {notice.role && <span>{tr('addAgent.poolRoleMissing', { role: notice.role })}</span>}
      {notice.bad.map((detail) => <span key={detail}>{tr('addAgent.poolRoleBad', { detail })}</span>)}
    </div>
  );
}
