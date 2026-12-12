/**
 * Codex workers burned model calls polling running commands: each empty `write_stdin` or
 * code-mode `wait` is a full model call that resends the whole context. Codex never sends
 * either tool to the PreToolUse hook (only the nested exec_command and friends reach it), so
 * this reads the rollout file Codex appends to and flags a run of poll-only calls.
 */

/** More poll-only model calls than this in a row trips the guard. */
export const MAX_EMPTY_POLLS_IN_A_ROW = 2;

export interface CodexPollCounts {
  emptyWriteStdin: number;
  waits: number;
  total: number;
  maxStreak: number;
  trailingStreak: number;
  /** Line index of the first poll in the trailing streak, or null when the streak is 0. */
  trailingStart: number | null;
}

const WRITE_STDIN = /tools\.write_stdin\(\s*\{([^}]*)\}/g;
const NESTED_TOOL = /tools\.([A-Za-z_$][\w$]*)\(/g;
const EMPTY_CHARS = /\bchars\s*:\s*(?:""|''|``)/;
const ANY_CHARS = /\bchars\s*:/;

const isEmptyWrite = (args: string): boolean => EMPTY_CHARS.test(args) || !ANY_CHARS.test(args);

/** Empty write_stdin calls in one exec cell's source, and whether the cell does nothing else. */
function execPolls(input: string): { empty: number; pollOnly: boolean } {
  let empty = 0, other = 0;
  for (const m of input.matchAll(WRITE_STDIN)) {
    if (isEmptyWrite(m[1])) empty++; else other++;
  }
  for (const m of input.matchAll(NESTED_TOOL)) if (m[1] !== 'write_stdin') other++;
  return { empty, pollOnly: empty > 0 && other === 0 };
}

/** Poll counts over a rollout file or its tail (a cut first line is skipped). */
export function codexPollCalls(text: string): CodexPollCounts {
  const c: CodexPollCounts = { emptyWriteStdin: 0, waits: 0, total: 0, maxStreak: 0, trailingStreak: 0, trailingStart: null };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    let o: { type?: string; payload?: { type?: string; name?: string; input?: unknown; call_id?: string } };
    try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload;
    if (o.type !== 'response_item' || !p || (p.type !== 'custom_tool_call' && p.type !== 'function_call')) continue;
    let poll = false;
    if (p.type === 'function_call' && p.name === 'wait') {
      c.waits++;
      poll = true;
    } else if (p.name === 'exec' && typeof p.input === 'string') {
      const e = execPolls(p.input);
      c.emptyWriteStdin += e.empty;
      poll = e.pollOnly;
    }
    if (poll) {
      if (c.trailingStreak++ === 0) c.trailingStart = i;
      if (c.trailingStreak > c.maxStreak) c.maxStreak = c.trailingStreak;
    } else {
      c.trailingStreak = 0;
      c.trailingStart = null;
    }
  }
  c.total = c.emptyWriteStdin + c.waits;
  return c;
}

export const CODEX_POLL_STEER =
  'Camp poll guard: you made %N poll-only calls in a row (empty write_stdin or wait), and each one resends your whole context. '
  + 'Stop polling. For a Unity run or request_job, end your turn: the result lands on your card and a fresh session starts on it. '
  + 'For any other long command, await it in ONE exec cell: first line // @exec: {"yield_time_ms": 3600000}, start it with exec_command, '
  + 'then loop write_stdin with chars "" and yield_time_ms 300000 inside the JS until it exits.';

export interface CodexPollHit { streak: number; message: string }

/** Fires once per streak that passes MAX_EMPTY_POLLS_IN_A_ROW, per agent. */
export class CodexPollGuard {
  /** Per agent, the first line of the last streak fired on. A tail read moves line indexes, so
   *  the key is that line's text (its call_id and timestamp make it unique). */
  private fired = new Map<string, string>();

  check(agentId: string, text: string): CodexPollHit | null {
    const c = codexPollCalls(text);
    if (c.trailingStreak <= MAX_EMPTY_POLLS_IN_A_ROW || c.trailingStart === null) return null;
    const key = text.split('\n')[c.trailingStart];
    if (this.fired.get(agentId) === key) return null;
    this.fired.set(agentId, key);
    return { streak: c.trailingStreak, message: CODEX_POLL_STEER.replace('%N', String(c.trailingStreak)) };
  }
}
