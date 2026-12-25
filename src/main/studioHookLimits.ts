/** Time limits for the studio hooks Camp runs for non-Claude engines (studioHooks.ts) and for the shims that ask for them. */
export interface StudioHookLimits {
  /** All guard hooks of one tool call together. A guard with no answer by then refuses the call. */
  guardMs: number;
  /** One advice hook. */
  adviceMs: number;
  /** All advice hooks of one event together. */
  adviceTotalMs: number;
  /** How long a non-Claude shim waits for Camp on a PreToolUse before it refuses the call. */
  shimMs: number;
}

export const STUDIO_HOOK_LIMITS_DEFAULT: Readonly<StudioHookLimits> = { guardMs: 20_000, adviceMs: 2_500, adviceTotalMs: 4_000, shimMs: 30_000 };

/** The engines' own limit on Camp's PreToolUse hook. An engine lets the call run when its limit ends, so the shim must refuse first. */
export const PRE_TOOL_ENGINE_TIMEOUT_SEC = 60;
/** Leaves the shim's process time to start and answer inside the engine's limit on a loaded machine. */
const SHIM_MAX_MS = 45_000;

/** The studioHookLimits setting as Camp uses it. A value that is not usable is refused whole: every limit is then the default. */
export function studioHookLimits(value: unknown): { limits: StudioHookLimits; refused?: string } {
  const defaults = { ...STUDIO_HOOK_LIMITS_DEFAULT };
  if (value === undefined) return { limits: defaults };
  const refuse = (why: string) => ({ limits: defaults, refused: `${why}: ${JSON.stringify(value)}` });
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse('not an object');
  for (const [key, ms] of Object.entries(value)) {
    if (!Object.keys(defaults).includes(key)) return refuse(`unknown limit ${key}`);
    if (!Number.isInteger(ms) || (ms as number) < 1) return refuse(`${key} must be a whole number of 1 or more`);
  }
  const limits = { ...defaults, ...(value as Partial<StudioHookLimits>) };
  if (limits.shimMs > SHIM_MAX_MS) return refuse(`shimMs must be ${SHIM_MAX_MS} or less`);
  if (limits.guardMs + limits.adviceTotalMs >= limits.shimMs) return refuse('guardMs + adviceTotalMs must be less than shimMs');
  return { limits };
}
