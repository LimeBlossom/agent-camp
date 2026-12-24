/**
 * A Claude session whose camp MCP servers missed startup cannot finish its card, and says so only in its own
 * transcript (`failedMcpServers`). Read it early: before the first tool has run the session is restarted once;
 * a second failure, or one found after work started, mails the Boss with the error codes (card 580).
 * The Boss session has its own health check (hiveCampMcp.ts). Codex transcripts carry no such record.
 * Pure over `CampToolsWatchDeps`; mainBoot.ts wires it to the hook events.
 */

const CAMP_SERVERS: ReadonlySet<string> = new Set(['camp', 'camp_helper']);

export interface FailedServer { name: string; errorCode: string }

/** The camp servers the transcript's latest MCP record names as failed, and whether one is still connecting. */
export function missingCampServers(transcript: string): { failed: FailedServer[]; pending: boolean } {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"failedMcpServers"')) continue;
    try {
      const a = (JSON.parse(lines[i]) as { attachment?: { failedMcpServers?: unknown; pendingMcpServers?: unknown } }).attachment;
      if (!a || !Array.isArray(a.failedMcpServers)) continue;
      return {
        failed: (a.failedMcpServers as FailedServer[]).filter((s) => CAMP_SERVERS.has(s?.name)).map((s) => ({ name: s.name, errorCode: String(s.errorCode) })),
        pending: Array.isArray(a.pendingMcpServers) && a.pendingMcpServers.some((n) => CAMP_SERVERS.has(n))
      };
    } catch { /* a half-written line: the next event reads it whole */ }
  }
  return { failed: [], pending: false };
}

export interface CampToolsWatchDeps {
  read(transcriptPath: string): Promise<string>;
  isBoss(agentId: string): boolean;
  /** Restart on a fresh session now; false when Camp could not. */
  restart(agentId: string, reason: string): Promise<boolean>;
  mailBoss(agentId: string, subject: string, body: string): void;
  log(row: Record<string, unknown>): void;
}

/** `from`: where this run's records start; a resumed transcript still holds the earlier run's.
 *  `check`: the read in flight, shared by parallel tool calls. */
interface Session { id: string; worked: boolean; settled: boolean; from: number; restarting?: boolean; check?: Promise<void> }

const RESTARTING = 'Camp is restarting this session because its camp tools did not start. Do nothing more.';

export class CampToolsWatch {
  private sessions = new Map<string, Session>();
  /** Agents restarted for missing tools and not yet seen healthy. */
  private restarted = new Set<string>();
  constructor(private deps: CampToolsWatchDeps) {}

  async note(agentId: string, event: string, sessionId: string | undefined, transcriptPath: string | undefined, source?: string): Promise<string | undefined> {
    if (!sessionId || !transcriptPath || this.deps.isBoss(agentId)) return;
    let s = this.sessions.get(agentId);
    const resumed = event === 'SessionStart' && source === 'resume';
    if (s?.id !== sessionId || resumed) this.sessions.set(agentId, s = { id: sessionId, worked: false, settled: false, from: 0 });
    if (resumed) {
      try { s.from = (await this.deps.read(transcriptPath)).length; } catch { /* no transcript yet: all of it is this run's */ }
      return;
    }
    if (event === 'PostToolUse' || event === 'PostToolUseFailure') { s.worked = true; return; }
    const tool = event === 'PreToolUse';
    if (!s.restarting && !s.settled && (event === 'Stop' || (tool && !s.worked))) {
      const run = s;
      s.check ??= this.check(agentId, run, transcriptPath, event === 'Stop').finally(() => { run.check = undefined; });
      await s.check;
    }
    if (!tool) return;
    if (s.restarting) return RESTARTING;
    // A call let through is work started: nothing may kill this session from here.
    s.worked = true;
  }

  private async check(agentId: string, s: Session, transcriptPath: string, stop: boolean): Promise<void> {
    let text: string;
    try { text = await this.deps.read(transcriptPath); } catch { return; }
    const { failed, pending } = missingCampServers(text.slice(s.from));
    // The record itself says whether any tool has run, in this process or an earlier one.
    const worked = s.worked || text.includes('"type":"tool_result"');
    if (!failed.length) {
      // A clean first turn: the tools are there, so stop reading and give back the restart.
      if (stop && !pending) { s.settled = true; this.restarted.delete(agentId); }
      return;
    }
    s.settled = true;
    const codes = failed.map((f) => `${f.name} ${f.errorCode}`).join(', ');
    const restart = !worked && !this.restarted.has(agentId);
    this.deps.log({ kind: 'camp-tools-missing', agentId, sessionId: s.id, codes, action: restart ? 'restart' : 'mail' });
    const mail = (why: string): void => this.deps.mailBoss(agentId, `${agentId} is running without its camp tools`,
      `${agentId}, session ${s.id}: ${codes}. ${why}. Restart it when the machine is less busy.`);
    if (!restart) return mail(worked ? 'it had already run tools, so Camp did not restart it' : 'Camp already restarted it once');
    this.restarted.add(agentId);
    s.restarting = true;
    // Not awaited: the held tool call must be answered while the restart runs.
    void this.deps.restart(agentId, `camp tools missing at startup: ${codes}`).catch(() => false).then((ok) => {
      if (ok) return;
      s.restarting = false;
      mail('Camp could not restart it');
    });
  }
}
