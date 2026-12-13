/** Card 2492: how many of a session's first calls only orient (read the card, inbox, tasks.json or git state). */

export interface SessionCall { name: string; input: { command?: unknown; code?: unknown; [k: string]: unknown } }
export interface SessionCalls { session: string; calls: readonly SessionCall[] }

/** The calls at the start of a session that are counted. */
export const ORIENT_WINDOW = 3;

const ORIENTING = [
  /\bhive-card\b/,
  /\bmy-tasks\.md\b/,
  /\bhandoff\.md\b/,
  /\/inbox\b/,
  /\btasks\.json\b/,
  /\btasks-archive\.jsonl\b/,
  /\bgit\s+(status|log|diff|branch|rev-list|rev-parse)\b/
];

function textOf(c: SessionCall): string {
  const i = c.input ?? {};
  return String(i.command ?? i.code ?? JSON.stringify(i));
}

export function isOrientingCall(c: SessionCall): boolean {
  const t = textOf(c);
  return ORIENTING.some((re) => re.test(t));
}

export function countOrientingCalls(calls: readonly SessionCall[], first = ORIENT_WINDOW): number {
  return calls.slice(0, first).filter(isOrientingCall).length;
}

export interface OrientingReport { sessions: number; orienting: number; perSession: number }

export function orientingReport(sessions: readonly SessionCalls[], first = ORIENT_WINDOW): OrientingReport {
  const orienting = sessions.reduce((n, s) => n + countOrientingCalls(s.calls, first), 0);
  return { sessions: sessions.length, orienting, perSession: sessions.length ? orienting / sessions.length : 0 };
}

/** The tool calls of one Claude session log (jsonl), in order. */
export function callsFromClaudeLog(jsonl: string): SessionCall[] {
  const out: SessionCall[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.includes('tool_use')) continue;
    try {
      const content = (JSON.parse(line) as { message?: { content?: unknown } }).message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content as Array<{ type?: string; name?: string; input?: SessionCall['input'] }>) {
        if (b?.type === 'tool_use' && b.name) out.push({ name: b.name, input: b.input ?? {} });
      }
    } catch { /* a torn line */ }
  }
  return out;
}
