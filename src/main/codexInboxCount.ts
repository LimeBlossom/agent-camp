/**
 * Counts the model calls a Codex worker spends on its hive inbox in one rollout: every
 * tool call whose command names the inbox, and the ack calls among them (filing a
 * message into inbox/.done). Each call resends the whole context, so the count is the cost.
 */

export interface CodexInboxCounts {
  /** Tool calls in the rollout (outputs excluded). */
  total: number;
  /** Calls whose command touches the inbox. */
  inbox: number;
  /** Inbox calls that file messages: hive-ack, a move or copy into .done, or a delete. */
  ack: number;
}

const INBOX = /\binbox\b/;
const ACK = /\bhive-ack\b|inbox\/\.done|\b(?:unlink|rm|mv)\b/;

export function codexInboxCalls(text: string): CodexInboxCounts {
  const c: CodexInboxCounts = { total: 0, inbox: 0, ack: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: { type?: string; payload?: { type?: string; input?: unknown; arguments?: unknown } };
    try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload;
    if (o.type !== 'response_item' || !p || (p.type !== 'custom_tool_call' && p.type !== 'function_call')) continue;
    c.total++;
    const cmd = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
    if (/\bhive-ack\b/.test(cmd) || INBOX.test(cmd)) {
      c.inbox++;
      if (ACK.test(cmd)) c.ack++;
    }
  }
  return c;
}
