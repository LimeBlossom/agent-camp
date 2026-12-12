'use strict';
// Merge-review verdict rules, shared by the harness (src/main/reviewVerdicts.ts) and the worker scorer
// (tools/merge-review-score.cjs). Plain CommonJS with no imports, so the scorer runs without a build step.

const VERDICT_WORDS = ['real', 'false', 'fixed', 'unjudged'];
// A card whose title starts "Merge review" is the work of scoring merge-review findings.
const MERGE_REVIEW_TITLE = /^merge review\b/i;

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Why one verdict is refused, or undefined. A real verdict needs missed:true, or a follow-up card with its outOfScope reason. */
function verdictRefusal(id, val) {
  const o = typeof val === 'string' ? { verdict: val } : isRecord(val) ? val : undefined;
  if (!o || typeof o.verdict !== 'string' || !VERDICT_WORDS.includes(o.verdict)) return `${id}: verdict must be real, false, fixed or unjudged`;
  const named = (k) => typeof o[k] === 'string' && o[k].trim().length > 0;
  if (o.verdict === 'real' && o.missed !== true && !named('card')) {
    return `${id}: a real finding needs missed:true, or its follow-up card with an outOfScope reason`;
  }
  if (o.verdict === 'real' && o.card !== undefined && !named('outOfScope')) {
    return `${id}: a follow-up card is only for a finding outside the card's scope, so it needs outOfScope: "<why>"; a finding inside the scope is fixed on the card`;
  }
  return undefined;
}

/** A worker's `review-verdicts` body, checked before anything is written. No side effects. */
function reviewVerdictsRequest(body, findingIds) {
  const v = isRecord(body) ? body.verdicts : undefined;
  if (!isRecord(v) || Object.keys(v).length === 0) return { ok: false, error: 'verdicts must be a non-empty object of finding id to verdict' };
  for (const [id, val] of Object.entries(v)) {
    if (!findingIds.includes(id)) return { ok: false, error: `unknown finding ${id}` };
    const error = verdictRefusal(id, val);
    if (error) return { ok: false, error };
  }
  return { ok: true, verdicts: v };
}

/** Whether a sender may record verdicts: the Boss, or an agent holding an open merge-review card. */
function mayScoreReviewVerdicts(sender, godId, cards) {
  if (!sender) return false;
  if (sender === godId) return true;
  return (Array.isArray(cards) ? cards : []).some((c) => isRecord(c) && c.assignee === sender && c.status !== 'done'
    && typeof c.title === 'string' && MERGE_REVIEW_TITLE.test(c.title.trim()));
}

module.exports = { VERDICT_WORDS, isRecord, verdictRefusal, reviewVerdictsRequest, mayScoreReviewVerdicts };
