// Settings of the weekly hot file check (card camp-weekly-hot-file-check): one definition for the harness beat and the
// Settings screen, so both fill a bad or missing value the same way.

export interface HotFileReviewSettings {
  enabled: boolean;
  /** 0 = Sunday ... 6 = Saturday. */
  day: number;
  lookbackMonths: number;
  perProject: number;
  minFixCommits: number;
  restWeeks: number;
}

export const HOT_FILE_DEFAULTS: HotFileReviewSettings = { enabled: true, day: 1, lookbackMonths: 4, perProject: 3, minFixCommits: 5, restWeeks: 8 };

export const HOT_FILE_NUMBER_KEYS = ['lookbackMonths', 'perProject', 'minFixCommits', 'restWeeks'] as const;
export type HotFileNumberKey = typeof HOT_FILE_NUMBER_KEYS[number];

const LAST_DAY = 6;

/** Each bad or missing value falls back to its own default. */
export function normalizeHotFileReview(raw: unknown): HotFileReviewSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const whole = (key: 'day' | HotFileNumberKey, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const v = r[key];
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : HOT_FILE_DEFAULTS[key];
  };
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : HOT_FILE_DEFAULTS.enabled,
    day: whole('day', 0, LAST_DAY),
    lookbackMonths: whole('lookbackMonths', 1),
    perProject: whole('perProject', 1),
    minFixCommits: whole('minFixCommits', 1),
    restWeeks: whole('restWeeks', 1)
  };
}

/** What the Settings screen holds while it is edited: its number fields as typed. */
export type HotFileDraft = { enabled: boolean; day: number } & Record<HotFileNumberKey, string>;

export function hotFileDraft(saved: unknown): HotFileDraft {
  const s = normalizeHotFileReview(saved);
  return { enabled: s.enabled, day: s.day, lookbackMonths: String(s.lookbackMonths), perProject: String(s.perProject), minFixCommits: String(s.minFixCommits), restWeeks: String(s.restWeeks) };
}

/** The value Save writes for a draft. An empty or bad field takes its default. */
export function hotFileFromDraft(draft: HotFileDraft): HotFileReviewSettings {
  return normalizeHotFileReview({ ...draft, ...Object.fromEntries(HOT_FILE_NUMBER_KEYS.map((key) => [key, Number(draft[key])])) });
}
