type Event = Record<string, any>;
const LIMIT = 'Quota readings are account-wide timing evidence; they cannot assign provider usage to a card or include activity outside Camp.';

function timestamp(row: Event): number {
  const value = row.ts ?? row.observedAt;
  return typeof value === 'number' ? value : Date.parse(value);
}
function localDate(ms: number, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}
function inRange(row: Event, from: string, to: string, timezone: string): boolean {
  const ms = timestamp(row);
  return Number.isFinite(ms) && localDate(ms, timezone) >= from && localDate(ms, timezone) <= to;
}
function modelOf(row: Event): string | undefined {
  const model = row.model ?? row.chosen;
  return typeof model === 'string' ? model.replace(/^claude\//, '').replace(/\[[^\]]*\]$/, '') : undefined;
}
function fundingOf(row: Event): string {
  const funding = String(row.funding ?? '').toLowerCase();
  if (funding === 'subscription' || funding === 'api' || funding === 'promo') return funding;
  if (row.usd > 0) return 'api-or-promo';
  return 'unknown';
}

export function buildClaudeQuotaReport(input: { from: string; to: string; timezone?: string; quotaHistory: Event[]; events: Event[]; usage: Event[]; mapId?: (id: string) => string }) {
  const mapId = input.mapId ?? ((id: string) => id);
  const timezone = input.timezone ?? 'UTC';
  const quotaHistory = input.quotaHistory.filter((r) => inRange(r, input.from, input.to, timezone)).sort((a, b) => timestamp(a) - timestamp(b));
  const allEvents = input.events;
  const events = allEvents.filter((r) => inRange(r, input.from, input.to, timezone));
  const picks = events.filter((r) => r.kind === 'model-pick');
  const confirmations = events.filter((r) => r.kind === 'inference-confirmed');
  // Cost ledger rows are cumulative; latest observed totals per agent/session win.
  const usageBySession = new Map<string, Event>();
  for (const row of input.usage.filter((r) => inRange(r, input.from, input.to, timezone))) {
    const agent = mapId(row.agent_id ?? row.agentId ?? '');
    const session = row.session_id ?? row.sessionId ?? '';
    const key = `${agent}\0${session}`;
    const prior = usageBySession.get(key);
    if (!prior || timestamp(row) >= timestamp(prior)) usageBySession.set(key, row);
  }
  const rowsByCard = new Map<string, Event[]>();
  const unattributed: Event[] = [];
  const represented = new Set<string>();
  const pickReason = (pick: Event, agentId: string): string => {
    if (pick.assignmentReason && pick.assignmentReason !== 'tier') return pick.assignmentReason;
    const at = timestamp(pick);
    const recent = allEvents.filter((e) => e.kind !== 'model-pick' && e.agentId === agentId && timestamp(e) <= at).sort((a, b) => timestamp(b) - timestamp(a))[0];
    if (recent?.kind === 'limit-resume' || recent?.kind === 'compact-resume' || recent?.kind === 'agent-sdk-wake' && recent.wake === 'resume') return 'resume';
    if (recent?.kind === 'agent-restart' || recent?.kind === 'agent-crash-revive' && recent.revive === true) return 'retry';
    return pick.assignmentReason ?? 'unknown';
  };
  for (const [key, usage] of usageBySession) {
    const [agentId, sessionId] = key.split('\0');
    const model = modelOf(usage);
    if (!model?.startsWith('claude-')) continue;
    const confirmation = confirmations.find((e) => e.sessionId === sessionId && (!e.agentId || e.agentId === agentId));
    const confirmationAt = confirmation ? timestamp(confirmation) : timestamp(usage);
    const pick = picks.filter((e) => e.agentId === agentId && e.card && (e.sessionId === sessionId || !e.sessionId)
      && modelOf(e) === model && timestamp(e) <= confirmationAt).sort((a, b) => timestamp(b) - timestamp(a))[0];
    const activity = {
      status: 'confirmed-usage', agentId, sessionId, model,
      tier: pick?.tier ?? usage.tier,
      assignmentReason: pick ? pickReason(pick, agentId) : usage.assignmentReason ?? 'unknown',
      ...(confirmation ? { firstConfirmedAt: new Date(timestamp(confirmation)).toISOString() } : { firstObservedUsageAt: new Date(timestamp(usage)).toISOString() }),
      funding: fundingOf(confirmation ?? usage),
      input: usage.input ?? 0, output: usage.output ?? 0,
      cacheRead: usage.cache_read ?? usage.cacheRead ?? 0,
      cacheCreation: usage.cache_creation ?? usage.cacheCreation ?? 0
    };
    represented.add(`${agentId}\0${sessionId}\0${model}`);
    if (pick?.card) {
      const card = String(pick.card);
      const list = rowsByCard.get(card) ?? [];
      list.push(activity);
      rowsByCard.set(card, list);
    } else unattributed.push(activity);
  }
  for (const confirmation of confirmations) {
    const model = modelOf(confirmation);
    const key = `${confirmation.agentId ?? ''}\0${confirmation.sessionId ?? ''}\0${model ?? ''}`;
    if (model?.startsWith('claude-') && !represented.has(key)) unattributed.push({
      status: 'confirmed-inference-no-usage-sample', agentId: confirmation.agentId, sessionId: confirmation.sessionId,
      model, firstConfirmedAt: new Date(timestamp(confirmation)).toISOString(), funding: fundingOf(confirmation)
    });
  }
  for (const pick of picks) {
    if (!pick.card) continue;
    const card = String(pick.card);
    const list = rowsByCard.get(card) ?? [];
    const alreadyHasSession = list.some((a) => a.agentId === pick.agentId && (!pick.sessionId || a.sessionId === pick.sessionId));
    if (!alreadyHasSession) list.push({ status: 'picked-no-confirmed-inference', agentId: pick.agentId, sessionId: pick.sessionId, model: modelOf(pick), tier: pick.tier, assignmentReason: pick.assignmentReason ?? 'unknown' });
    rowsByCard.set(card, list);
  }
  const staleAfterMs = 15 * 60 * 1000;
  const previousByMeter = new Map<string, Event>();
  const quotaWithChanges = quotaHistory.map((row) => {
    const changes: Event = {};
    for (const name of ['fiveHour', 'sevenDay', 'sevenDayFable']) {
      const current = row.meters?.[name];
      const previous = previousByMeter.get(name);
      if (current && previous) {
        changes[name] = {
          percentDelta: typeof current.percent === 'number' && typeof previous.percent === 'number' ? current.percent - previous.percent : undefined,
          reportedResetChanged: current.resetsAt !== undefined && previous.resetsAt !== undefined && current.resetsAt !== previous.resetsAt
        };
      }
      if (current) previousByMeter.set(name, current);
    }
    return { ...row, stale: Date.now() - timestamp(row) > staleAfterMs, changes };
  });
  const latestQuota = quotaHistory.at(-1);
  const quotaStatus = !latestQuota ? 'missing' : Date.now() - timestamp(latestQuota) > staleAfterMs ? 'stale' : 'available';
  return {
    from: input.from, to: input.to, timezone, quotaStatus, quotaHistory: quotaWithChanges,
    cards: [...rowsByCard].sort(([a], [b]) => a.localeCompare(b)).map(([card, activity]) => ({ card, activity })),
    unattributed, attributionLimit: LIMIT
  };
}
