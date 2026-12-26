import React from 'react';
import { MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT } from '../../../shared/autoCompact';

/** A compaction point entered in k tokens. An out-of-range entry is clamped, and the field shows what was saved.
 *  Empty clears the value. */
export function CompactAtInput({ value, placeholder, label, title, width = 56, onCommit }: {
  value: number | undefined;
  placeholder: string;
  label: string;
  title?: string;
  width?: number;
  onCommit: (tokens: number | undefined) => void;
}) {
  const shown = value === undefined ? '' : String(value / 1000);
  return (
    <input
      key={shown}
      type="number"
      min={MIN_AUTO_COMPACT_AT / 1000}
      max={MAX_AUTO_COMPACT_AT / 1000}
      step={10}
      defaultValue={shown}
      placeholder={placeholder}
      title={title}
      aria-label={label}
      onBlur={(e) => {
        const raw = e.currentTarget.value.trim();
        if (raw === '') { if (value !== undefined) onCommit(undefined); return; }
        if (!Number.isFinite(Number(raw))) return;
        const tokens = Math.min(MAX_AUTO_COMPACT_AT, Math.max(MIN_AUTO_COMPACT_AT, Math.round(Number(raw) * 1000)));
        e.currentTarget.value = String(tokens / 1000);
        if (tokens !== value) onCommit(tokens);
      }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      style={{ width, fontFamily: 'var(--cth-font-mono)', fontSize: 11, flexShrink: 0 }}
    />
  );
}
