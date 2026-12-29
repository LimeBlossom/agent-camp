/**
 * Picking an engine from how much of each subscription is left. A temporary worker's
 * spawn request may list `engines` in order of preference; the first one that is
 * installed and below ENGINE_FULL_PERCENT of its tighter window gets the worker
 * (chooseEngine). A persistent agent's fresh start balances over its own model list
 * (balanceEngines). Pure, so test/engine-choice.test.cjs can pin both.
 */
import { inferAgentProvider, isAgentProvider, type AgentProvider } from '../shared/agentProvider';
import { isMaxPercent } from '../shared/modelBalance';
import { artWalkSettings, imageOnlyRefusal } from '../shared/modelTiers';
import { VISUAL_CHECK_POINTER, WORK_KINDS, imageMakingEngineError, isWorkKind, type WorkKind } from '../shared/workKind';

/** An engine a request can name: which CLI runs it, and on which model when that is
 *  what separates it from another engine on the same CLI. agy has a quota pool each for
 *  Gemini and for Claude and GPT, so each is a separate engine. */
export interface Engine {
  id: EngineId;
  provider: AgentProvider;
  model?: string;
  description?: string;
}

export type EngineId = 'agy' | 'agy-claude' | 'codex' | 'claude' | 'agent-sdk';

export const DEFAULT_ENGINES: Record<EngineId, Engine> = {
  // Pinned: agy changes its own default model between releases, and the cheap tier must not
  // follow agy's default onto a model nobody has tested or budgeted.
  agy: { id: 'agy', provider: 'antigravity', model: 'gemini-4-hydrogen-high', description: 'Gemini Hydrogen' },
  'agy-claude': { id: 'agy-claude', provider: 'antigravity', model: 'claude-opus-5-5-high', description: "Claude Opus 5.5 on agy's separate quota" },
  codex: { id: 'codex', provider: 'codex' },
  claude: { id: 'claude', provider: 'claude' },
  // Headless Agent SDK wake runner billed only to the Console key (agentSdkWorker.ts). Opt-in: it is
  // never in PROMPT_ENGINE_ORDER or a default list, only picked when a request/agent names it, and it
  // has no subscription meter (CreditsLedger bounds it), so engineFor() never maps a CLI to it.
  'agent-sdk': { id: 'agent-sdk', provider: 'claude', model: 'claude-sonnet-5-6', description: 'Agent SDK on promo/API credits (CAMP_CONSOLE_KEY only)' }
};

export const ENGINES = DEFAULT_ENGINES;

export interface EngineThresholds {
  fullPercent: number;
  headroomMargin: number;
  resetSoonMs: number;
}

export interface EngineConfig {
  engines?: Partial<Record<EngineId, Partial<Engine>>>;
  engineThresholds?: Partial<EngineThresholds>;
}

export interface EngineOptions {
  engines?: Partial<Record<EngineId, Partial<Engine>>>;
  thresholds?: Partial<EngineThresholds>;
}

/** Only compiled engine IDs and providers can be configured. */
export function getEngines(config: EngineConfig = {}): Record<EngineId, Engine> {
  const result = {} as Record<EngineId, Engine>;
  for (const id of Object.keys(DEFAULT_ENGINES) as EngineId[]) {
    const base = DEFAULT_ENGINES[id];
    const entry = config.engines?.[id];
    result[id] = {
      ...base,
      ...(isAgentProvider(entry?.provider) ? { provider: entry.provider } : {}),
      ...(typeof entry?.model === 'string' ? { model: entry.model } : {}),
      ...(typeof entry?.description === 'string' ? { description: entry.description } : {}),
      id
    };
  }
  return result;
}

export function getEngineThresholds(config: EngineConfig = {}): EngineThresholds {
  const result = { ...DEFAULT_ENGINE_THRESHOLDS };
  for (const key of Object.keys(result) as (keyof EngineThresholds)[]) {
    const value = config.engineThresholds?.[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0
      && (key !== 'fullPercent' || (value > 0 && value <= 100))) result[key] = value;
  }
  return result;
}

/** Camp's engine order per work kind, used when a spawn request names no engines, command or
 *  provider (card 2235: the Boss no longer picks). Code, judgment, writing, design and neural-net never go to Codex
 *  (Lime 11-19); art kinds keep the Codex-first walk, which Codex reserves quota for. */
const CLAUDE_FIRST: EngineId[] = ['claude', 'agy-claude', 'agy'];
const CODEX_FIRST: EngineId[] = ['codex', 'claude', 'agy-claude', 'agy'];
/** Writing starts on the writing model, which runs on agy (Lime 2026-11-28). */
const AGY_FIRST: EngineId[] = ['agy', 'claude', 'agy-claude'];
export const KIND_ENGINES: Record<WorkKind, readonly EngineId[]> = {
  code: CLAUDE_FIRST,
  research: CLAUDE_FIRST,
  writing: AGY_FIRST,
  design: CLAUDE_FIRST,
  'game-design': CLAUDE_FIRST,
  'neural-net': CLAUDE_FIRST,
  coverage: CLAUDE_FIRST,
  splat: CODEX_FIRST,
  'visual-judgment': CODEX_FIRST,
  'image-making': CODEX_FIRST,
  video: CODEX_FIRST
};

/** The engines a spawn of this kind walks; an absent or unknown kind is code. With agy off
 *  (shared/noSonnet.ts agyOn) writing walks none of the agy engines. */
export function defaultEnginesForKind(kind: unknown, agy = true): EngineId[] {
  const engines = isWorkKind(kind) ? KIND_ENGINES[kind] : KIND_ENGINES.code;
  return kind === 'writing' && !agy ? engines.filter((e) => !e.startsWith('agy')) : [...engines];
}

/**
 * The engines a spawn request walks. A named list, command or provider wins, and a hard card
 * keeps the tier walk Lime configured, so only a non-hard request with none of those gets the
 * kind defaults (undefined means "leave the request's engines alone"), less the engines `cfg` keeps for image-making.
 */
export function spawnRequestEngines(
  req: { hard: boolean; engines?: unknown; command?: unknown; provider?: unknown; kind?: unknown },
  agy = true,
  cfg: EngineConfig & Parameters<typeof artWalkSettings>[0] = {}
): EngineId[] | undefined {
  if (req.hard || req.engines !== undefined || req.command || req.provider) return undefined;
  const table = getEngines(cfg);
  const settings = artWalkSettings(cfg);
  const kind = isWorkKind(req.kind) ? req.kind : undefined;
  return defaultEnginesForKind(req.kind, agy).filter((id) => !imageOnlyRefusal(table[id].provider, kind, settings));
}

/**
 * A spawn's named provider and engine list, held to imageOnlyProviders: why it is refused, or the list less the
 * engines kept for image-making. A request with no kind is code.
 */
export function imageOnlySpawn(
  provider: string | undefined,
  engines: unknown,
  kind: unknown,
  cfg: EngineConfig & Parameters<typeof artWalkSettings>[0] = {}
): { error: string } | { engines?: EngineRef[] } {
  const settings = artWalkSettings(cfg);
  const work = isWorkKind(kind) ? kind : undefined;
  const named = provider ? imageOnlyRefusal(provider, work, settings) : null;
  if (named) return { error: named };
  const table = getEngines(cfg);
  const asked = parseEngineList(engines);
  const refusals: string[] = [];
  const kept = asked.filter((ref) => {
    const why = imageOnlyRefusal(table[engineRefId(ref)]?.provider ?? '', work, settings);
    if (why) refusals.push(why);
    return !why;
  });
  if (!refusals.length) return {};
  return kept.length ? { engines: kept } : { error: refusals[0] };
}

/** What the Boss reads about engines: Camp picks them, so only kind and difficulty are taught. */
export const SPAWN_KIND_PROSE = `Camp picks the engine from \`kind\` (${WORK_KINDS.join('|')}): code, research, writing, design and neural-net
never run on Codex; writing starts on Neon while agy is in the model tiers, art kinds start on Codex, but only when the worker's own judgment of a look or the images it
makes are the deliverable: a visual check is code, and ${VISUAL_CHECK_POINTER}. \`difficulty\` (easy|normal|hard)
picks the model tier. Name \`provider\` only to override; Lime's engine reservations still apply.`;

const ALIASES: Record<string, EngineId> = {
  agy: 'agy',
  antigravity: 'agy',
  'agy-claude': 'agy-claude',
  // The retired Argon pool: an old config or request that names it runs on agy.
  'agy-argon': 'agy',
  codex: 'codex',
  claude: 'claude',
  'agent-sdk': 'agent-sdk'
};

/** An engine at or past this share of its tighter usage window is skipped. */
export const ENGINE_FULL_PERCENT = 85;

/** Percent used of each engine's tighter window; undefined when there is no reading. */
export type EngineUsage = Partial<Record<EngineId, number>>;

/** chooseEngine takes either a bare percent per engine or a full reading with pace. */
export type EngineUsageOrReadings = Partial<Record<EngineId, number | EngineReading>>;

export interface EngineChoice {
  engine: Engine;
  /** One line for the Boss and the log: what was picked and why. */
  reason: string;
}

/** A request's engine with its own usage cap: skipped once its meter reaches `maxPercent`. */
export interface CappedEngine {
  engine: EngineId;
  maxPercent: number;
}

/** An entry of a request's `engines` list: a bare engine, or one with a cap. */
export type EngineRef = EngineId | CappedEngine;

export function engineRefId(ref: EngineRef): EngineId {
  return typeof ref === 'string' ? ref : ref.engine;
}

/** The request's `engines` list as known engines, in order, without repeats. An item is
 *  "codex", "codex@50" or { engine, maxPercent }; one with a bad cap is dropped rather
 *  than run uncapped. */
export function parseEngineList(raw: unknown): EngineRef[] {
  if (!Array.isArray(raw)) return [];
  const out: EngineRef[] = [];
  for (const e of raw) {
    let name = '';
    let cap: unknown;
    if (typeof e === 'string') {
      const at = e.indexOf('@');
      name = (at >= 0 ? e.slice(0, at) : e).trim().toLowerCase();
      if (at >= 0) cap = /^\s*\d+\s*$/.test(e.slice(at + 1)) ? Number(e.slice(at + 1)) : NaN;
    } else if (e && typeof e === 'object') {
      const o = e as { engine?: unknown; maxPercent?: unknown };
      name = typeof o.engine === 'string' ? o.engine.trim().toLowerCase() : '';
      cap = o.maxPercent;
    }
    const id = Object.hasOwn(ALIASES, name) ? ALIASES[name] : undefined;
    if (!id || out.some((r) => engineRefId(r) === id)) continue;
    if (cap === undefined) out.push(id);
    else if (isMaxPercent(cap)) out.push({ engine: id, maxPercent: cap });
  }
  return out;
}

/** The first listed engine that is installed and has known room, unless a later metered one
 *  with room ranks ahead on the reset-soon or lockout rule (see balanceEngines). An engine
 *  with no reading is deprioritized behind metered engines with known room, but stays usable
 *  as a fallback ahead of 100%-spent engines (and when no engine has a reading, preference
 *  order decides). When every installed metered engine is full, the least-used live one is
 *  taken rather than failing the worker. Null when no installed engine is free of an explicit
 *  refusal. */
export function chooseEngine(
  engines: ReadonlyArray<EngineRef | string>,
  usage: EngineUsageOrReadings,
  installed: (p: AgentProvider) => boolean,
  blocked: (engine: Engine) => boolean = () => false,
  options: EngineOptions = {}
): EngineChoice | null {
  const table = getEngines({ engines: options.engines });
  // "codex@50" arrives unparsed from callers that skip parseEngineList; a bare id passes through.
  const refs = engines.flatMap((e) => (typeof e === 'string' && !e.includes('@') ? [e as EngineId] : parseEngineList([e])));
  const usable = refs.filter((ref) => {
    const id = engineRefId(ref);
    return Object.hasOwn(table, id) && installed(table[id].provider) && !blocked(table[id]);
  });
  if (!usable.length) return null;
  const readings: EngineReadings = {};
  for (const id of usable.map(engineRefId)) {
    const u = usage[id];
    if (typeof u === 'number') readings[id] = { percent: u };
    else if (u && u.percent !== undefined) readings[id] = u;
  }
  const pick = pickCandidate(usable.map((ref) => ({ engine: engineRefId(ref), label: engineRefId(ref), ...(typeof ref === 'object' ? { maxPercent: ref.maxPercent } : {}) })), readings, { margin: Infinity, whenFull: 'least-used' }, 0, getEngineThresholds({ engineThresholds: options.thresholds }));
  if (!pick) return null;
  return { engine: table[engineRefId(usable[pick.index])], reason: pick.reason };
}

/** An ephemeral spawn's engine pick. `agent-sdk` has no CLI to launch (a PTY worker would run on the
 *  subscription), so it is always blocked here and lists like ['agent-sdk', 'claude'] fall through to
 *  the next entry. It runs only for agents enrolled in `agentSdkAgents`, woken by the scheduler. */
export function chooseSpawnEngine(
  engines: ReadonlyArray<EngineRef | string>,
  usage: EngineUsageOrReadings,
  installed: (p: AgentProvider) => boolean,
  refused: (engine: Engine) => boolean,
  options: EngineOptions = {}
): { choice: EngineChoice } | { wait: string } | { error: string } {
  const blocked = (e: Engine): boolean => e.id === 'agent-sdk' || refused(e);
  const choice = chooseEngine(engines, usage, installed, blocked, options);
  const table = getEngines({ engines: options.engines });
  const refs = engines.flatMap((e) => (typeof e === 'string' && !e.includes('@') ? [e as EngineId] : parseEngineList([e])));
  // pickCandidate falls back to the least used engine when all are full, which would spawn past a
  // request's own maxPercent; the request's cap is its word, so a pick over it waits instead.
  const overCap = (id: string): boolean => {
    const ref = refs.find((r) => engineRefId(r) === id);
    const cap = typeof ref === 'object' ? ref.maxPercent : undefined;
    const u = (usage as Record<string, unknown>)[id];
    const percent = typeof u === 'number' ? u : (u as { percent?: number } | undefined)?.percent;
    return cap !== undefined && percent !== undefined && percent >= cap;
  };
  if (choice && !overCap(choice.engine.id)) return { choice };
  // Installed and unrefused but over its cap: only quota stands in the way, so the request waits.
  const waitingOn = refs.map(engineRefId).filter((id) => Object.hasOwn(table, id) && installed(table[id].provider) && !blocked(table[id]));
  if (waitingOn.length) return { wait: `engine capacity: ${waitingOn.join(', ')} installed but at its usage cap` };
  const ids = engines.map((e) => (typeof e === 'string' && !e.includes('@') ? e : engineRefId(parseEngineList([e])[0] ?? (e as EngineRef))));
  const sdkNote = ids.includes('agent-sdk')
    ? "; 'agent-sdk' cannot be spawned as an ephemeral worker: it runs enrolled agents headless via config.agentSdkAgents, so list another engine as a fallback"
    : '';
  return { error: `none of the requested engines (${ids.join(', ')}) is installed and free of known refusals${sdkNote}` };
}

/** The Boss's engine pick (Pikachu). Its PTY rungs are tried first, exactly as chooseEngine ranks them; the
 *  headless 'agent-sdk' rung is taken only once every PTY rung is blocked (installed, refused or spent). A ladder
 *  with no PTY rung has nothing to fall back from, so it is an error. `sdkFallback` marks the SDK pick so the
 *  caller can run the wake headless as the Boss. */
export function chooseBossEngine(
  engines: ReadonlyArray<EngineRef | string>,
  usage: EngineUsageOrReadings,
  installed: (p: AgentProvider) => boolean,
  refused: (engine: Engine) => boolean,
  options: EngineOptions = {}
): { choice: EngineChoice; sdkFallback: boolean } | { error: string } {
  const refs = engines.flatMap((e) => (typeof e === 'string' && !e.includes('@') ? [e as EngineId] : parseEngineList([e])));
  const ptyRefs = refs.filter((ref) => engineRefId(ref) !== 'agent-sdk');
  const sdkListed = ptyRefs.length !== refs.length;
  if (!ptyRefs.length) {
    return { error: "the Boss ladder has no PTY engine ('agent-sdk' is only a fallback behind one of claude, codex or agy)" };
  }
  const pty = chooseEngine(ptyRefs, usage, installed, refused, options);
  if (pty) return { choice: pty, sdkFallback: false };
  if (sdkListed) {
    // The SDK runs on the Console key and needs no CLI, so the install check does not apply to it.
    const sdk = chooseEngine(refs.filter((ref) => engineRefId(ref) === 'agent-sdk'), usage, () => true, refused, options);
    if (sdk) return { choice: sdk, sdkFallback: true };
  }
  return { error: `every PTY engine on the Boss ladder (${ptyRefs.map(engineRefId).join(', ')}) is not installed, refused or spent` };
}

/** The Boss's headless fallback decision, shared by the live gate (index.ts bossSdkGate) and its tests. `ladder` is the
 *  Boss's engine list from config; `usable` holds the PTY engines with at least one usable walk entry. The Boss is
 *  exhausted only when its ladder lists 'agent-sdk' and every PTY rung is blocked. The SDK rung never counts as a PTY
 *  rung, so an agent-sdk entry in `usable` changes nothing. */
export function bossFallbackState(input: {
  ladder: ReadonlyArray<string>;
  usable: ReadonlySet<string>;
  installed: (p: AgentProvider) => boolean;
  options?: EngineOptions;
}): { exhausted: boolean } {
  const refused = (e: Engine) => e.id !== 'agent-sdk' && !input.usable.has(e.id);
  const picked = chooseBossEngine([...input.ladder], {}, input.installed, refused, input.options ?? {});
  return { exhausted: 'sdkFallback' in picked && picked.sdkFallback };
}

/** A window that resets within this long counts as empty: it will have room again before
 *  a fresh session has done much. */
export const RESET_SOON_MS = 15 * 60_000;

/** A persistent agent leaves its preferred (earlier) entry for a later one only when the
 *  preferred one's pace is at least this many points higher. Pace is still percent of a
 *  window, only taken at reset instead of now, so the unit is unchanged. */
export const HEADROOM_MARGIN = 30;

export const DEFAULT_ENGINE_THRESHOLDS: EngineThresholds = {
  fullPercent: ENGINE_FULL_PERCENT,
  headroomMargin: HEADROOM_MARGIN,
  resetSoonMs: RESET_SOON_MS
};

/** Pace never divides by less than this share of a window elapsed, so a reading taken
 *  early in a window projects at most 1/PACE_MIN_ELAPSED times its real percent. */
export const PACE_MIN_ELAPSED = 0.1;

export const FIVE_HOURS_MS = 5 * 3_600_000;
export const SEVEN_DAYS_MS = 7 * 86_400_000;

/** One usage window: percent used and, when known, when it resets (ms since epoch) and
 *  how long the window is. */
export interface UsageWindow {
  percent: number;
  resetsAtMs?: number;
  lengthMs?: number;
  /** When the provider sampled this window, ms since epoch. */
  sampleAtMs?: number;
}

/** An engine as the balancer sees it: percent used of its tighter window after the
 *  reset-soon discount, and, when it is full, when it next has room. `pace` and
 *  `lockoutMs` come from its longest window (the 7d), which decides who gets work:
 *  Lime 2026-10-23, running out of a week matters more than of the next 5 hours. A
 *  shorter window only stops an engine, through `percent` at ENGINE_FULL_PERCENT. With
 *  no window of known length, pace and lockout are the worst among its windows. They
 *  only order candidates that have room, while skipping, the all-full fallbacks and
 *  exhaustion stay on `percent`. */
export interface EngineReading {
  percent?: number;
  roomAtMs?: number;
  /** The window `percent` came from, e.g. "5h". */
  window?: string;
  /** The ranking window's own percent and name, when it is not the one `percent` came from. */
  rankPercent?: number;
  rankWindow?: string;
  pace?: number;
  /** The window `pace` came from; absent when that window's length or reset is unknown,
   *  so its pace is its real percent. */
  paceWindow?: string;
  /** How long the engine is projected to sit empty before its reset: the longest
   *  projectedLockoutMs among its windows, 0 when none runs dry. */
  lockoutMs?: number;
  /** Time until the ranking window resets, and the percent it is projected to leave
   *  unused at that reset (100 minus pace, so 0 for an engine at or over pace) per hour
   *  until then; only for a ranking window longer than RESET_PRIORITY_MS not yet reset. */
  resetInMs?: number;
  unusedPerHour?: number;
  /** The ranking window resets within RESET_PRIORITY_MS, is under 100%, projects no
   *  lockout, and no other window is at ENGINE_FULL_PERCENT: the engine has room
   *  however high `percent` is (2026-10-23 ledger: Claude's last 6% of 7d was skipped). */
  spendBeforeReset?: boolean;
}

export type EngineReadings = Partial<Record<EngineId, EngineReading>>;

/** Fold an engine's windows into one reading at `nowMs`. A window past its reset or
 *  within RESET_SOON_MS of it reads 0%. `roomAtMs` is the latest reset among the windows
 *  that are full, since the engine has room only once all of them have reset; unknown
 *  when any full window has no reset time. */
export function readEngine(windows: ReadonlyArray<UsageWindow | undefined>, nowMs: number, options: EngineOptions = {}): EngineReading {
  const { fullPercent, resetSoonMs } = getEngineThresholds({ engineThresholds: options.thresholds });
  const known = windows.filter((w): w is UsageWindow => !!w && typeof w.percent === 'number' && Number.isFinite(w.percent));
  if (!known.length) return {};
  const eff = known.map((w) => ({ ...w, percent: w.resetsAtMs !== undefined && w.resetsAtMs - nowMs < resetSoonMs ? 0 : w.percent }));
  const top = eff.reduce((a, b) => (b.percent > a.percent ? b : a));
  const sized = eff.filter((w) => w.lengthMs !== undefined && w.lengthMs > 0);
  const longest = sized.length ? sized.reduce((a, b) => ((b.lengthMs as number) > (a.lengthMs as number) ? b : a)) : undefined;
  const paced = eff.map((w) => ({ w, pace: projectedPercent(w, nowMs) }));
  const rank = longest ? paced.find((p) => p.w === longest)! : paced.reduce((a, b) => (b.pace > a.pace ? b : a));
  const base: EngineReading = { percent: top.percent };
  const win = windowName(top.lengthMs);
  if (win) base.window = win;
  if (longest && longest !== top && longest.percent !== top.percent) {
    base.rankPercent = longest.percent;
    const rankWin = windowName(longest.lengthMs);
    if (rankWin) base.rankWindow = rankWin;
  }
  base.pace = rank.pace;
  const paceWin = rank.w.resetsAtMs !== undefined ? windowName(rank.w.lengthMs) : undefined;
  if (paceWin) base.paceWindow = paceWin;
  base.lockoutMs = longest ? projectedLockoutMs(longest, nowMs) : Math.max(...eff.map((w) => projectedLockoutMs(w, nowMs)));
  if (longest && longest.resetsAtMs !== undefined && longest.resetsAtMs > nowMs && (longest.lengthMs as number) > RESET_PRIORITY_MS) {
    // Real percent, not the reset-soon 0%: the room about to be lost is what is really left.
    const real = { ...longest, percent: known[eff.indexOf(longest)].percent };
    base.resetInMs = longest.resetsAtMs - nowMs;
    base.unusedPerHour = Math.max(0, 100 - projectedPercent(real, nowMs)) / (Math.max(base.resetInMs, 60_000) / 3_600_000);
    if (base.resetInMs < RESET_PRIORITY_MS && real.percent < 100 && projectedLockoutMs(real, nowMs) === 0
      && eff.every((w) => w === longest || w.percent < fullPercent)) base.spendBeforeReset = true;
  }
  if (top.percent < fullPercent || base.spendBeforeReset) return base;
  const full = eff.filter((w) => w.percent >= fullPercent);
  if (full.some((w) => w.resetsAtMs === undefined)) return base;
  return { ...base, roomAtMs: Math.max(...full.map((w) => w.resetsAtMs as number)) };
}

/** Percent used projected to the window's reset at the rate so far: percent over the
 *  share of the window elapsed, that share floored at PACE_MIN_ELAPSED. A window with
 *  no known length or reset time projects as its real percent. */
export function projectedPercent(w: UsageWindow, nowMs: number): number {
  if (!(w.percent > 0) || w.resetsAtMs === undefined || !w.lengthMs || !(w.lengthMs > 0)) return w.percent;
  const elapsed = Math.min(1, Math.max(0, 1 - (w.resetsAtMs - nowMs) / w.lengthMs));
  return w.percent / Math.max(elapsed, PACE_MIN_ELAPSED);
}

/** How long a window is projected to sit at 100% before it resets: the reset minus the
 *  run-out time, at the rate so far from the window's start (the same elapsed floor as
 *  projectedPercent). 0 for a window whose pace is 100% or less, or whose length or
 *  reset is unknown. */
export function projectedLockoutMs(w: UsageWindow, nowMs: number): number {
  const pace = projectedPercent(w, nowMs);
  if (!(pace > 100) || w.resetsAtMs === undefined || !w.lengthMs || !(w.lengthMs > 0)) return 0;
  const runOutMs = Math.max(nowMs, w.resetsAtMs - w.lengthMs + (w.lengthMs * 100) / pace);
  return Math.max(0, w.resetsAtMs - runOutMs);
}

/** Two projected lockouts closer than this count as equal, and the pace rule decides.
 *  A run-out time moves by about this much per meter point on a 7d window mid-week
 *  (68% at 1.96 days in: one point shifts it ~1 h), so a smaller gap is meter rounding. */
export const LOCKOUT_TIE_MS = 3_600_000;

/** A ranking window longer than this that resets within it puts its engine on the
 *  use-it-or-lose-it rule (see pickCandidate): Lime 2026-10-23, an engine close to its
 *  reset is prioritised, since its unused room is lost at the reset. Such a window at
 *  ENGINE_FULL_PERCENT or more does not skip the engine while it is projected not to
 *  lock out (see EngineReading.spendBeforeReset). */
export const RESET_PRIORITY_MS = 24 * 3_600_000;

/** "~3.4d", "~2.4h", "~40m". */
export function lockoutText(ms: number): string {
  if (ms >= 86_400_000) return `~${(ms / 86_400_000).toFixed(1)}d`;
  if (ms >= 3_600_000) return `~${(ms / 3_600_000).toFixed(1)}h`;
  return `~${Math.max(1, Math.round(ms / 60_000))}m`;
}

/** "5h", "7d", or undefined when the length is unknown. */
export function windowName(lengthMs: number | undefined): string | undefined {
  if (!lengthMs || !(lengthMs > 0)) return undefined;
  const h = lengthMs / 3_600_000;
  return h >= 24 && Number.isInteger(h / 24) ? `${h / 24}d` : `${Math.round(h * 10) / 10}h`;
}

/** Which usage meter backs a provider + model, or undefined for a CLI with no meter.
 *  agy's Claude and GPT models draw on its second pool. */
export function engineFor(provider: AgentProvider, model?: string): EngineId | undefined {
  if (provider === 'claude') return model === 'triage-local' ? undefined : 'claude';
  if (provider === 'codex') return 'codex';
  if (provider === 'antigravity') {
    return model && /claude|gpt/i.test(model) ? 'agy-claude' : 'agy';
  }
  return undefined;
}

export interface Candidate {
  /** The meter this candidate draws on; undefined reads as "no reading". */
  engine?: EngineId;
  /** How the reason names it, e.g. "codex/gpt-6.2-sol". */
  label: string;
  /** Explicit refusal; excluded even from all-full fallback. */
  blocked?: boolean;
  /** This entry's own cutoff (1-100) in place of the global fullPercent. */
  maxPercent?: number;
}

interface PickPolicy {
  /** Points a later candidate must undercut the current pick by to replace it. */
  margin: number;
  /** All full: take the least used, or the one whose room comes back first. */
  whenFull: 'least-used' | 'soonest-reset';
}

/** "codex/gpt-6.2-sol 68% of 7d, pace 242%", the ranking window first; a tighter
 *  shorter window follows as "5h 90%" since it is what can skip the engine. */
export function describeReading(c: Candidate, readings: EngineReadings): string {
  const r = c.engine ? readings[c.engine] : undefined;
  const u = r?.percent;
  if (u === undefined) return `${c.label} no reading`;
  const pct = (p: number, w?: string) => (w ? `${Math.round(p)}% of ${w}` : `${Math.round(p)}% used`);
  const tight = r?.window ? `${r.window} ${Math.round(u)}%` : `${Math.round(u)}% on a window of unknown length`;
  const real = r?.rankPercent !== undefined ? `${pct(r.rankPercent, r.rankWindow)}, ${tight}` : pct(u, r?.window);
  const resets = r?.resetInMs !== undefined && r.resetInMs < RESET_PRIORITY_MS ? `, resets in ${lockoutText(r.resetInMs)}` : '';
  const lock = (r?.lockoutMs === undefined ? '' : r.lockoutMs > 0 ? `, lockout ${lockoutText(r.lockoutMs)}` : ', no lockout') + resets;
  if (r?.pace === undefined) return `${c.label} ${real}${lock}`;
  if (!r.paceWindow) return `${c.label} ${real}, pace ${Math.round(r.pace)}% (raw, window length unknown)${lock}`;
  const on = r.paceWindow !== (r.rankWindow ?? r.window) ? ` on ${r.paceWindow}` : '';
  return `${c.label} ${real}, pace ${Math.round(r.pace)}%${on}${lock}`;
}

export function minutesUntil(ms: number, nowMs: number): string {
  const m = Math.max(0, Math.round((ms - nowMs) / 60_000));
  return m >= 120 ? `${Math.round(m / 60)}h` : `${m}m`;
}

/** The shared walk behind chooseEngine and balanceEngines. Candidates are already
 *  installed and allowed; their order is the preference. */
function pickCandidate(
  cands: readonly Candidate[],
  readings: EngineReadings,
  policy: PickPolicy,
  nowMs: number,
  thresholds: EngineThresholds
): { index: number; reason: string; full?: boolean } | null {
  if (!cands.length) return null;
  const used = (i: number): number | undefined => {
    const e = cands[i].engine;
    return e ? readings[e]?.percent : undefined;
  };
  const pace = (i: number): number | undefined => {
    const e = cands[i].engine;
    return e ? readings[e]?.pace ?? readings[e]?.percent : undefined;
  };
  const lockout = (i: number): number | undefined => {
    const e = cands[i].engine;
    return e ? readings[e]?.lockoutMs : undefined;
  };
  const unusedRate = (i: number): number => { const e = cands[i].engine; return (e ? readings[e]?.unusedPerHour : undefined) ?? 0; };
  const resetsSoon = (i: number): boolean => {
    const e = cands[i].engine;
    const left = e ? readings[e]?.resetInMs : undefined;
    return left !== undefined && left < RESET_PRIORITY_MS;
  };
  const hasRoom = (i: number): boolean => {
    const u = used(i);
    if (u === undefined) return false;
    const e = cands[i].engine;
    const cap = cands[i].maxPercent;
    if (cap !== undefined) return u < cap;
    return u < thresholds.fullPercent || (!!e && !!readings[e]?.spendBeforeReset && u < 100);
  };
  const skipped: string[] = [];
  let best = -1;
  let switched = '';
  let switchedFrom = -1;
  const skippedIdx: number[] = [];
  const unreadIdx: number[] = [];
  for (let i = 0; i < cands.length; i++) {
    if (!cands[i].blocked) {
      if (used(i) === undefined) unreadIdx.push(i);
    }
    if (cands[i].blocked || !hasRoom(i)) { skipped.push(describeReading(cands[i], readings)); skippedIdx.push(i); continue; }
    if (best < 0) { best = i; continue; }
    // An entry under its own cap stays preferred: the cap is how a ladder says "use this first until X".
    if (cands[best].maxPercent !== undefined) continue;
    if (resetsSoon(best) || resetsSoon(i)) {
      const rb = unusedRate(best);
      const ri = unusedRate(i);
      if (ri > rb) {
        switched = `; preferred ${describeReading(cands[best], readings)}: ${ri.toFixed(1)}%/h left unused at reset against ${rb.toFixed(1)}%/h`;
        switchedFrom = best;
        best = i;
      }
      continue;
    }
    const lb = lockout(best);
    const li = lockout(i);
    if (lb !== undefined && li !== undefined && Math.abs(lb - li) >= LOCKOUT_TIE_MS) {
      if (li < lb) {
        switched = `; preferred ${describeReading(cands[best], readings)}: ${lockoutText(lb - li)} longer lockout`;
        switchedFrom = best;
        best = i;
      }
      continue;
    }
    const ub = pace(best);
    const ui = pace(i);
    if (ub !== undefined && ui !== undefined && ub - ui >= policy.margin) {
      switched = `; preferred ${describeReading(cands[best], readings)} paces ${Math.round(ub - ui)} points higher${policy.margin !== HEADROOM_MARGIN && Number.isFinite(policy.margin) ? `; headroom margin ${policy.margin}%` : ''}`;
      switchedFrom = best;
      best = i;
    }
  }
  if (best >= 0) {
    const why = skipped.length ? `; skipped ${skipped.join(', ')}` : '';
    // Every candidate's reading is in the line, so a pick can be audited later.
    const rest = cands.map((_, i) => i).filter((i) => i !== best && i !== switchedFrom && !skippedIdx.includes(i));
    const also = rest.length ? `; also ${rest.map((i) => describeReading(cands[i], readings)).join(', ')}` : '';
    return { index: best, reason: `${describeReading(cands[best], readings)}${switched}${why}${also}` };
  }
  // Fresh boot (no candidate has a meter reading yet): preserve preference order.
  if (unreadIdx.length && unreadIdx.length === cands.filter((c) => !c.blocked).length) {
    const pick = unreadIdx[0];
    const blockedSkipped = cands.map((_, i) => i).filter((i) => cands[i].blocked);
    const why = blockedSkipped.length ? `; skipped ${blockedSkipped.map((i) => describeReading(cands[i], readings)).join(', ')}` : '';
    const rest = cands.map((_, i) => i).filter((i) => i !== pick && !blockedSkipped.includes(i));
    const also = rest.length ? `; also ${rest.map((i) => describeReading(cands[i], readings)).join(', ')}` : '';
    return { index: pick, reason: `${describeReading(cands[pick], readings)}${why}${also}` };
  }
  // A spent engine (100%, or forced there by applyExhaustion) would only refuse, so an
  // entry merely past the configured cutoff (or one with no reading) beats it; it is taken
  // only when all are spent. Among live entries, metered <100% beats an unknown reading.
  const eligible = cands.map((_, i) => i).filter((i) => !cands[i].blocked);
  if (!eligible.length) return null;
  const live = eligible.filter((i) => (used(i) ?? 0) < 100);
  const order = live.length ? live : eligible;
  const cmpNum = (a: number, b: number): number => (a === b ? 0 : a - b);
  if (policy.whenFull === 'least-used') {
    order.sort((a, b) => cmpNum(used(a) ?? Infinity, used(b) ?? Infinity) || a - b);
    return { full: true, index: order[0], reason: `every listed engine is at ${thresholds.fullPercent}%+ (${skipped.join(', ')}); took the least used` };
  }
  const roomAt = (i: number): number => { const e = cands[i].engine; return (e ? readings[e]?.roomAtMs : undefined) ?? Infinity; };
  order.sort((a, b) => cmpNum(roomAt(a), roomAt(b)) || cmpNum(used(a) ?? Infinity, used(b) ?? Infinity) || a - b);
  const first = order[0];
  const when = Number.isFinite(roomAt(first)) ? ` (room in ${minutesUntil(roomAt(first), nowMs)})` : '';
  return { full: true, index: first, reason: `every entry is at ${thresholds.fullPercent}%+ (${skipped.join(', ')}); took the one that resets soonest${when}` };
}

/** A persistent agent's pick on a fresh start, from its ordered model list.
 *  The rule, in order:
 *  1. An entry whose meter is at ENGINE_FULL_PERCENT or more, or has no reading, is skipped
 *     while any metered entry has known room, unless its ranking window is spendBeforeReset.
 *     A window resetting within RESET_SOON_MS already reads 0% (see readEngine). When no
 *     non-local entry has a reading (fresh boot), preference order decides.
 *  2. Among the rest, when either of two entries has a ranking window resetting within
 *     RESET_PRIORITY_MS, the one projected to leave more unused percent per hour left
 *     before its reset wins (use it or lose it; an entry at or over pace, or with no such
 *     window, counts 0), and the steps
 *     below are not consulted for that pair.
 *  3. Otherwise the earliest entry wins, unless a later one is projected to lock
 *     out (sit empty before its reset, see projectedLockoutMs) at least LOCKOUT_TIE_MS
 *     less, or, with lockouts within LOCKOUT_TIE_MS of each other, its pace (projected
 *     percent at reset, see projectedPercent) is at least HEADROOM_MARGIN points lower;
 *     then that one does. The walk repeats against the new pick, so both are always
 *     measured from the current winner.
 *  4. When no metered entry has room, the one whose full windows reset soonest wins, among
 *     the entries not at 100% when there are any (with metered <100% ahead of unread entries,
 *     and both ahead of 100%-spent entries).
 *  Explicitly blocked entries are excluded, even from the all-full fallback. */
export function balanceEngines(
  cands: readonly Candidate[],
  readings: EngineReadings,
  nowMs: number,
  options: EngineOptions = {}
): { index: number; reason: string; full?: boolean } | null {
  const thresholds = getEngineThresholds({ engineThresholds: options.thresholds });
  const eligible = cands.map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => (candidate.engine as string | undefined) !== 'local');
  const pick = pickCandidate(eligible.map(({ candidate }) => candidate), readings,
    { margin: thresholds.headroomMargin, whenFull: 'soonest-reset' }, nowMs, thresholds);
  return pick ? { ...pick, index: eligible[pick.index].index } : null;
}

/** Where a live agent moves when its engine is spent: the balancer's pick among entries
 *  under ENGINE_FULL_PERCENT, else the least-used entry that is not spent. An entry at
 *  89% still has room for a session; the soonest-reset rule would send it back to the
 *  spent engine it is leaving. Returns a spent entry only when every entry is spent. */
export function limitSwitchPick(
  cands: readonly Candidate[],
  readings: EngineReadings,
  nowMs: number,
  options: EngineOptions = {}
): { index: number; reason: string; full?: boolean } | null {
  const thresholds = getEngineThresholds({ engineThresholds: options.thresholds });
  const eligible = cands.map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => (candidate.engine as string | undefined) !== 'local');
  const pick = pickCandidate(eligible.map(({ candidate }) => candidate), readings,
    { margin: thresholds.headroomMargin, whenFull: 'least-used' }, nowMs, thresholds);
  return pick ? { ...pick, index: eligible[pick.index].index } : null;
}

/** The tighter of two windows, as percent used. */
export function tighter(...percents: Array<number | undefined>): number | undefined {
  const vals = percents.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? Math.max(...vals) : undefined;
}

/** Why a spawn request of kind image-making would start on a Claude engine, or undefined. The
 *  first listed engine decides; with no list, the named provider or command (else defaultCommand). */
export function imageMakingSpawnError(req: { kind?: unknown; engines?: unknown; provider?: unknown; command?: unknown; kindReason?: unknown; defaultCommand?: string }): string | undefined {
  if (req.kind !== 'image-making') return undefined;
  const first = parseEngineList(req.engines)[0];
  const command = typeof req.command === 'string' && req.command.trim() ? req.command : undefined;
  const claude = first !== undefined && !command && !req.provider
    ? engineRefId(first) === 'claude' || engineRefId(first) === 'agy-claude'
    : inferAgentProvider(command ?? (req.provider ? undefined : req.defaultCommand ?? 'claude'), req.provider) === 'claude';
  return imageMakingEngineError({ kind: req.kind, claude, kindReason: req.kindReason, who: 'this spawn request' });
}
