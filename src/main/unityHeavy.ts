/** One heavy Unity run at a time on the machine. A heavy run is a player build or a lightmap bake:
 *  several at once hard-lock it. */

/** Regexes, each tried against a request's executeMethod and against its args joined by spaces.
 *  The leading [\w.]* keeps a method pattern from matching args, which start with "-".
 *  -buildTarget alone is left out: compile checks and captures pass it and build nothing. */
export const UNITY_HEAVY_PATTERNS_DEFAULT: readonly string[] = [
  '^[\\w.]*\\.Build(WebGL|Linux|Windows|SteamContent)\\w*$',
  '^[\\w.]*\\.Build\\w*Player$',
  '^[\\w.]*(Web|Windows|Imago)\\w*\\.Build$',
  '^[\\w.]*MomentumTools\\.Build$',
  '^[\\w.]*MapBakeTool\\.Bake\\w+$',
  '^[\\w.]*\\.BakeAndRender$',
  '^[\\w.]*(JunkMapProbe|BakedMapVisibilityProbe)\\.Run$',
  // Builds a player from inside the capture when the built one is stale.
  '^[\\w.]*CaptureReelRun\\.Run$',
  '-testPlatform Standalone'
];

/** The setting's regexes; anything but a non-empty list of valid regex strings gives the default. */
export function unityHeavyPatterns(setting: unknown): RegExp[] {
  if (Array.isArray(setting) && setting.length > 0 && setting.every((s) => typeof s === 'string' && s !== '')) {
    try { return (setting as string[]).map((s) => new RegExp(s)); } catch { /* one bad regex: the default */ }
  }
  return UNITY_HEAVY_PATTERNS_DEFAULT.map((s) => new RegExp(s));
}

/** A request that names nothing a pattern matches is not heavy. */
export function isHeavyRequest(method: unknown, args: unknown, patterns: RegExp[]): boolean {
  const subjects = [
    typeof method === 'string' ? method : '',
    Array.isArray(args) ? args.filter((a) => typeof a === 'string').join(' ') : ''
  ].filter(Boolean);
  return patterns.some((p) => subjects.some((s) => p.test(s)));
}

/** A Unity process as the broker lists it; argv is present when it runs a method or a test platform. */
export interface UnityProcessSeen { pid: number; projectPath?: string; argv?: string[] }

const argAfter = (argv: string[], flag: string): string | undefined => {
  const i = argv.findIndex((a) => a.toLowerCase() === flag.toLowerCase());
  return i >= 0 ? argv[i + 1] : undefined;
};

/** What each broker run was asked to do, and the refusal for a second heavy one. */
export class HeavyRuns {
  private readonly runs = new Map<string, { method: unknown; args: unknown }>();
  constructor(private readonly setting: () => unknown) {}

  note(runId: string, method: unknown, args: unknown): void {
    this.runs.set(runId, { method, args });
  }

  isHeavy(method: unknown, args: unknown): boolean {
    return isHeavyRequest(method, args, unityHeavyPatterns(this.setting()));
  }

  /** Why this request waits, or null. running is the broker's live run ids; outside lists the Unity
   *  processes it did not start, and is read only for a heavy candidate. */
  busyReason(method: unknown, args: unknown, running: Iterable<string>, outside: () => UnityProcessSeen[]): string | null {
    const patterns = unityHeavyPatterns(this.setting());
    if (!isHeavyRequest(method, args, patterns)) return null;
    const why = (who: string, what: unknown): string =>
      `heavy run ${who}${typeof what === 'string' && what ? ` (${what})` : ''} is running; only one player build or lightmap bake runs on this machine at a time`;
    for (const id of running) {
      const run = this.runs.get(id);
      if (run && isHeavyRequest(run.method, run.args, patterns)) return why(id, run.method);
    }
    for (const p of outside()) {
      if (!p.argv) continue;
      const theirs = argAfter(p.argv, '-executeMethod');
      if (isHeavyRequest(theirs, p.argv.slice(1), patterns)) return why(`Unity process ${p.pid} outside the broker`, theirs);
    }
    return null;
  }
}
