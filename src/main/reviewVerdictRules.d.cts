// Typings for the plain-CommonJS verdict rules (reviewVerdictRules.cjs), also run by tools/merge-review-score.cjs.
export declare const VERDICT_WORDS: readonly string[];
export declare function isRecord(v: unknown): v is Record<string, unknown>;
export declare function verdictRefusal(id: string, val: unknown): string | undefined;
export declare function reviewVerdictsRequest(body: unknown, findingIds: readonly string[]): { ok: true; verdicts: Record<string, unknown> } | { ok: false; error: string };
export declare function mayScoreReviewVerdicts(sender: string, godId: string | null, cards: readonly unknown[]): boolean;
