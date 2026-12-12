/** The message stream of an Agent SDK wake, kept per agent in a bounded buffer for the agent detail view. */
import type { WorkerStreamEvent } from '../main/agentSdkWorker';

export const SDK_TRANSCRIPT_MAX_ENTRIES = 200;
export const SDK_TRANSCRIPT_TEXT_MAX = 1500;
const ELLIPSIS = '...';

export interface SdkTranscriptEntry {
  kind: 'text' | 'tool' | 'result';
  text: string;
  at: number;
  /** Rises with every entry ever recorded, so a capped buffer still shows what is new. */
  seq: number;
  /** The tool's name (kind 'tool'). */
  name?: string;
  /** A failed tool result (kind 'result'). */
  isError?: boolean;
}

const clip = (s: string): string => (s.length > SDK_TRANSCRIPT_TEXT_MAX ? `${s.slice(0, SDK_TRANSCRIPT_TEXT_MAX - ELLIPSIS.length)}${ELLIPSIS}` : s);

export class SdkTranscriptBuffer {
  private readonly byAgent = new Map<string, SdkTranscriptEntry[]>();
  private seq = 0;

  /** Records a displayable event (reply text, tool call, tool result); turn/session/context events are not shown. */
  append(agentId: string, ev: WorkerStreamEvent, at: number): void {
    let entry: Omit<SdkTranscriptEntry, 'seq'> | null = null;
    if (ev.t === 'text') entry = { kind: 'text', text: clip(ev.text), at };
    else if (ev.t === 'tool') entry = { kind: 'tool', name: ev.name, text: clip(ev.detail ?? ''), at };
    else if (ev.t === 'result') entry = { kind: 'result', text: clip(ev.text), isError: ev.isError, at };
    if (!entry) return;
    const list = this.byAgent.get(agentId) ?? [];
    list.push({ ...entry, seq: ++this.seq });
    if (list.length > SDK_TRANSCRIPT_MAX_ENTRIES) list.splice(0, list.length - SDK_TRANSCRIPT_MAX_ENTRIES);
    this.byAgent.set(agentId, list);
  }

  entries(agentId: string): SdkTranscriptEntry[] { return (this.byAgent.get(agentId) ?? []).map((e) => ({ ...e })); }

  reset(agentId: string): void { this.byAgent.delete(agentId); }

  /** Drops the transcript of every agent not in `keep`. */
  retain(keep: ReadonlySet<string>): void { for (const id of [...this.byAgent.keys()]) if (!keep.has(id)) this.byAgent.delete(id); }
}
