/** Append-only pane log with a size cap: past `maxBytes` the file rotates to `<file>.1` (one generation kept). */
import { appendFileSync, renameSync, statSync } from 'node:fs';

export const PANE_LOG_MAX_BYTES = 2_000_000;

export function appendCappedLog(file: string, text: string, maxBytes: number = PANE_LOG_MAX_BYTES): void {
  try {
    if (statSync(file).size + Buffer.byteLength(text) > maxBytes) renameSync(file, `${file}.1`);
  } catch { /* no file yet */ }
  appendFileSync(file, text);
}
