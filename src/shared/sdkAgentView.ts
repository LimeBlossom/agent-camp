/** How the renderer shows an Agent SDK worker: it has no PTY, so it is drawn from a small snapshot main
 *  publishes (`agent-sdk:state`): the enrolled ids, the wakes currently running with their progress, and the
 *  last wake's outcome for each idle worker. */

/** The running wake's latest step: a tool call (its label) or the model's reply text. */
export interface SdkWakeStep { label: string; at: number }
export interface SdkWakeState {
  running: boolean; lastStreamAt: number | null; queuedMessageIds: string[]; stalled: boolean;
  /** Wake kind (todo / doing / rework / inbox), the card the wake works, the assistant turns so far, the latest step. */
  wake?: string | null; cardId?: string | null; turns?: number; current?: SdkWakeStep | null;
  /** The running wake's cost so far, priced from its turns' usage (an estimate until the wake's result lands). */
  usd?: number;
}
/** How an idle worker's last wake ended. */
export interface SdkLastWake { exit: string; cardId: string | null; turns: number; costUsd: number | null; at: number }
/** A worker's context window: tokens in the last turn's prompt against the model's window. */
export interface SdkContext { tokens: number; limit: number }
export interface SdkStateSnapshot { enrolled: string[]; wakes: Record<string, SdkWakeState>; last?: Record<string, SdkLastWake>; context?: Record<string, SdkContext>; costs?: Record<string, number> }
export interface SdkAgentView { isSdk: boolean; status: 'working' | 'dormant'; stalled: boolean; queued: number }

/** The stream facts main keeps per running wake (the scheduler implements this for sdkStateSnapshot). */
export interface SdkStateSource {
  isRunning(id: string): boolean;
  lastStreamAt(id: string): number | null;
  queuedMessageIds(id: string): string[];
  progressOf?(id: string): { wake: string | null; cardId: string | null; turns: number; current: SdkWakeStep | null; usd?: number } | undefined;
  lastOutcomeOf?(id: string): SdkLastWake | undefined;
  /** The context size of the worker's latest turn (kept after the wake ends), when known. */
  contextOf?(id: string): SdkContext | undefined;
  /** The worker's settled spend over its finished wakes, kept across restarts. */
  totalUsdOf?(id: string): number;
}

const TOOL_LABEL_MAX = 120;
const ELLIPSIS = '...';
const REDACTED = '[redacted]';

const VALUE = `(?:"[^"]*"|'[^']*'|[^\\s"'&]+)`;
const CREDENTIAL_WORD = '(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|credential)';

/** Credential-shaped text in a tool's detail (a Bash command can carry one), replaced before the label reaches the phone.
 *  Covers: Authorization / Bearer values (quoted or not), --token-style flags and name=value / name: value pairs whose
 *  name contains token, password, secret, api key, access key or credential (env assignments, header lines, query strings),
 *  user:password@ in a URL, AWS AKIA/ASIA key ids, JWTs, and sk- / gh*_ / xox*- prefixed keys. Any other secret shape is not caught. */
const SECRET_PATTERNS: RegExp[] = [
  new RegExp(`(\\bAuthorization:\\s*["']?(?:Bearer\\s+|Basic\\s+|Token\\s+)?)${VALUE}`, 'gi'),
  /(\bBearer\s+)[^\s"']+/gi,
  // A flag is credential-shaped when its LAST name segment is the credential word (--token, --api-key, --client-secret):
  // --max-tokens, --token-limit and --no-credential-check carry no credential, so their values pass through.
  new RegExp(`(--?(?:[A-Za-z0-9]+[-_])*${CREDENTIAL_WORD}(?:=|\\s+))${VALUE}`, 'gi'),
  new RegExp(`(\\b[\\w-]*${CREDENTIAL_WORD}[\\w-]*\\s*[=:]\\s*)${VALUE}`, 'gi'),
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+(?=@)/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /\b(?:sk|gh[pousr]|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g,
];

/** The detail with its credential-shaped values replaced by a marker. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((out, re) => out.replace(re, (match: string, lead?: unknown) => (typeof lead === 'string' ? `${lead}${REDACTED}` : REDACTED)), text);
}

/** One step's label: the tool name and what it was asked to do (the runner sends the detail), clipped to one line. */
export function toolLabel(name: string, detail?: string): string {
  const line = redactSecrets(detail ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return name;
  const clipped = line.length > TOOL_LABEL_MAX ? `${line.slice(0, TOOL_LABEL_MAX - ELLIPSIS.length)}${ELLIPSIS}` : line;
  return `${name}: ${clipped}`;
}

export function sdkAgentView(agentId: string, snap: SdkStateSnapshot | null | undefined): SdkAgentView {
  if (!snap || !snap.enrolled.includes(agentId)) return { isSdk: false, status: 'dormant', stalled: false, queued: 0 };
  const w = snap.wakes[agentId];
  if (!w || !w.running) return { isSdk: true, status: 'dormant', stalled: false, queued: 0 };
  return { isSdk: true, status: 'working', stalled: !!w.stalled, queued: w.queuedMessageIds.length };
}

/** The ids the SDK state publishes: the configured worker ids, plus the Boss while its headless wake runs (it is not
 *  enrolled in `agentSdkAgents`; its fallback wake is the only way it runs headless). */
export function sdkEnrolledFor(configured: string[], bossId: string | undefined, bossRunning: boolean): string[] {
  return bossId && bossRunning && !configured.includes(bossId) ? [...configured, bossId] : [...configured];
}

/** The Boss's row is headless, with its terminal input off, only while its SDK wake is running. */
export function bossHeadless(isBoss: boolean | undefined, sdk: SdkAgentView): boolean {
  return !!isBoss && sdk.isSdk && sdk.status === 'working';
}

/** The status a live card shows: an SDK worker with a running wake is working whatever its hook-derived status says
 *  (a headless wake has no PTY, so no hook ever reports it). A stalled wake is waiting, not working. */
export function sdkCardStatus<T extends string>(status: T, sdk: SdkAgentView): T | 'working' | 'waiting' {
  if (!sdk.isSdk || sdk.status !== 'working') return status;
  return sdk.stalled ? 'waiting' : 'working';
}

/** What an SDK worker's row says, shared by the desktop strip, the detail pane and the phone floor.
 *  Running: `headline` is the current step (or a stall / starting notice) and `progress` the wake kind, card and turns.
 *  Idle: no headline; `progress` is the last wake's outcome. `since` dates the current step. */
export interface SdkRowFacts { running: boolean; stalled: boolean; headline: string; progress: string; since: number | null }

const NO_ROW: SdkRowFacts = { running: false, stalled: false, headline: '', progress: '', since: null };

/** The row's one line: while running, the current step then the progress; when idle, the last wake's outcome (or '' when never woken). */
export function sdkRowLine(row: SdkRowFacts): string {
  if (!row.running) return row.progress;
  return row.progress ? `${row.headline} · ${row.progress}` : row.headline;
}

export function sdkRowFacts(agentId: string, snap: SdkStateSnapshot | null | undefined): SdkRowFacts {
  const view = sdkAgentView(agentId, snap);
  if (!view.isSdk) return NO_ROW;
  if (view.status === 'working' && snap?.wakes[agentId]) {
    const w = snap.wakes[agentId];
    const headline = view.stalled ? 'headless wake STALLED' : (w.current?.label ?? 'headless wake running');
    const progress = [w.wake, w.cardId, `turn ${w.turns ?? 0}`, w.usd ? `$${w.usd.toFixed(2)} so far` : '', totalPart(snap, agentId)].filter((p) => !!p).join(' · ');
    return { running: true, stalled: view.stalled, headline, progress, since: w.current?.at ?? null };
  }
  const o = snap?.last?.[agentId];
  return { ...NO_ROW, progress: [o ? lastWakeLine(o) : '', totalPart(snap, agentId)].filter((p) => !!p).join(' · ') };
}

/** The worker's settled spend, shown beside the live or last wake; '' before any wake has been paid for. */
function totalPart(snap: SdkStateSnapshot | null | undefined, agentId: string): string {
  const total = snap?.costs?.[agentId];
  return total ? `total $${total.toFixed(2)}` : '';
}

function lastWakeLine(o: SdkLastWake): string {
  const turns = `${o.turns} ${o.turns === 1 ? 'turn' : 'turns'}`;
  const cost = o.costUsd !== null ? ` · $${o.costUsd.toFixed(2)}` : '';
  return `last wake: ${o.exit}${o.cardId ? ` · ${o.cardId}` : ''} · ${turns}${cost}`;
}

/** Main side: the enrolled ids, an entry for each wake running now, and each idle worker's last outcome. */
export function sdkStateSnapshot(enrolled: string[], s: SdkStateSource, now: number, stallMs = 600_000): SdkStateSnapshot {
  const wakes: Record<string, SdkWakeState> = {};
  const last: Record<string, SdkLastWake> = {};
  const context: Record<string, SdkContext> = {};
  const costs: Record<string, number> = {};
  for (const id of enrolled) {
    const total = s.totalUsdOf?.(id);
    if (total !== undefined) costs[id] = total;
    const ctx = s.contextOf?.(id);
    if (ctx) context[id] = ctx;
    if (!s.isRunning(id)) {
      const outcome = s.lastOutcomeOf?.(id);
      if (outcome) last[id] = outcome;
      continue;
    }
    const at = s.lastStreamAt(id);
    const p = s.progressOf?.(id);
    wakes[id] = {
      running: true, lastStreamAt: at, queuedMessageIds: s.queuedMessageIds(id), stalled: at !== null && now - at > stallMs,
      wake: p?.wake ?? null, cardId: p?.cardId ?? null, turns: p?.turns ?? 0, current: p?.current ?? null, usd: p?.usd ?? 0
    };
  }
  return { enrolled: [...enrolled], wakes, last, context, costs };
}

/** The 0..8 gauge fill and numbers for an SDK worker's context, or null when no turn has reported one (the card shows n/a). */
export function sdkContextOf(agentId: string, snap: SdkStateSnapshot | null | undefined): (SdkContext & { progress: number }) | null {
  const c = snap?.context?.[agentId];
  if (!c || !Number.isFinite(c.tokens) || !(c.limit > 0)) return null;
  return { ...c, progress: Math.max(0, Math.min(8, Math.round((c.tokens / c.limit) * 8))) };
}
