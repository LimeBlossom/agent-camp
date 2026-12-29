/** Card 3986: the worker jail pins every project's base ref read-only, so git's own refusal (a lock or rename
 *  error on refs/heads/<base>) says nothing about why. This turns that refusal into a line naming the route. */

import { campToolCall, type CampToolEngine } from '../shared/campToolCall';

const REF_ERROR = /cannot (?:lock|update|delete) ref|update_ref failed|failed to update ref|unable to (?:create|write|update|delete|append)|could not delete|Read-only file system|Device or resource busy|Permission denied/i;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

/** What a git write failure can be read from: only a Bash command's stderr. Read/cat output (stdout, file bodies) never counts. */
export function baseRefFailureText(p: { tool_name?: unknown; tool_response?: unknown }): unknown {
  const r = p.tool_response;
  return p.tool_name === 'Bash' && r && typeof r === 'object' ? (r as { stderr?: unknown }).stderr : undefined;
}

/** The bases a failed git write named, from a tool's response or error text; [] when none. */
export function refusedBases(output: unknown, bases: readonly string[]): string[] {
  const text = textOf(output);
  if (!text || !REF_ERROR.test(text)) return [];
  const hit = new Set<string>();
  for (const base of bases) {
    const b = escapeRe(base);
    // A local lock or update error names `refs/heads/<base>`; a push's remote rejection (`-> <base> (...)`) is not the jail.
    if (new RegExp(`refs/heads/${b}(?![\\w./-])`).test(text)) hit.add(base);
  }
  return [...hit];
}

/** The context line for a worker whose git write to a base was refused, or null. */
export function baseRefNotice(output: unknown, bases: readonly string[], engine: CampToolEngine): string | null {
  const hit = refusedBases(output, bases);
  if (!hit.length) return null;
  const names = hit.map((b) => `\`${b}\``).join(', ');
  return `The worker sandbox keeps ${names} read-only: Camp's merge tool advances a project's base after the gate passes, and nothing inside the sandbox can. Commit on your own card branch and call ${campToolCall('finish_card', engine)}; do not retry the base update.`;
}
