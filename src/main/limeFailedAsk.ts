// Card 596: what a failed merge ask means. Once Lime fails one, its head is sent back, the next session keeps at least
// the tier that failed, and an ask left on a card already back with its worker closes instead of waiting on Lime.
import { classifyAskAnswer, isPlainRejection } from '../shared/askAnswerClass';
import { cardOwner } from '../shared/settleHandoff';
import { currentStep } from '../shared/cardSteps';
import { defaultTierFor, higherTier, stepUp, tierOfEntry, TIERS, type ModelTiers, type Tier } from '../shared/modelTiers';
import type { AgentModelEntry } from '../shared/modelEntry';
import { visualVerdictOf } from './visualVerdict';
import type { HiveTask } from './hiveTypes';
import { lastMergedHead } from './sentBackWork';
import type { HiveManager } from './hive';

type Ask = NonNullable<HiveTask['humanQA']>[number];

const MERGE_ASK_TEXT = /approve the merge\?|Reply \*\*good\*\* to merge/i;
const JUNK = /\b(?:junk|garbage|trash|rubbish)\s+ask|\bask\b.{0,20}\b(?:junk|garbage|trash|rubbish)\b/i;
const STRONGER = /\b(?:stronger|better|smarter|more (?:capable|powerful))\s+(?:agent|model|worker|ai)\b/i;

const MEDIA = '(?:pictures?|images?|photos?|screenshots?|stills?|videos?|clips?|evidence|media)';
const WHERE = '(?: (?:on|in|with|for) (?:this|that|the|your) (?:ask|card|question|message|merge))?(?: (?:here|attached|again|at all|please|to (?:look at|judge|see)))*';
const NO_EVIDENCE = [
  `(?:(?:there (?:is|are|was|were)|there's|i (?:see|got)|(?:this|the) (?:ask|card|question) has|still) )*(?:no|missing(?: an?| the)?|without(?: an?| any)?) ${MEDIA}${WHERE}`,
  `(?:(?:the|an?) )?${MEDIA} (?:is|are) (?:missing|not (?:attached|here|shown|showing|loading))${WHERE}`,
  `i (?:can't|cannot|can not|don't) see (?:an?|any|the) ${MEDIA}${WHERE}`,
  `(?:please )?(?:add|attach|send|show(?: me)?|include|embed|(?:i )?needs?) (?:an?|the|some) ${MEDIA}${WHERE}`
].map((p) => new RegExp(`^${p}$`));

/** An ask whose text asks Lime to merge, whoever wrote it. */
export const isMergeAskText = (q: unknown): boolean => typeof q === 'string' && MERGE_ASK_TEXT.test(q);

/** True only when every clause of the answer says the evidence is missing; anything else about the work is a real failure. */
export function isEvidenceOnly(a: string): boolean {
  const clauses = a.toLowerCase().replace(/[\u2018\u2019]/g, "'").split(/[.!;,\n]+|\b(?:and|but)\b/).map((c) => c.trim().replace(/\s+/g, ' ')).filter(Boolean);
  return clauses.length > 0 && clauses.every((c) => NO_EVIDENCE.some((re) => re.test(c)));
}

/** Lime failed this head only for missing evidence, and a visual PASS at that same head is newer than the answer. */
export function evidenceSupplied(card: HiveTask, head: string): boolean {
  const sent = card.sentBackHead;
  if (!sent || sent.by !== 'lime' || sent.evidenceOnly !== true || head !== sent.head) return false;
  const v = visualVerdictOf(card);
  return v?.verdict === 'PASS' && v.head === head.toLowerCase() && Date.parse(v.at) > Date.parse(sent.at);
}

const liveAction = (task: HiveTask, q: string) => (task.approveAction?.q === q ? task.approveAction : undefined);

/** A merge ask still open on a card sent back since it was posted: nothing merges on its answer. The status alone proves
 *  nothing: a yes/no ask (no branch, so no approveAction) is live on a doing card until a send-back newer than it. */
export function isLeftoverMergeAsk(task: HiveTask, e: Pick<Ask, 'q' | 'askedAt'>): boolean {
  if (task.status === 'done' || !isMergeAskText(e.q) || liveAction(task, e.q)) return false;
  // sentBackHead is written only when a head is found; sendBackHistory is stamped on every send-back.
  const sentAt = [task.sentBackHead?.at, ...(task.sendBackHistory ?? []).map((s) => s.when)];
  return sentAt.some((at) => Date.parse(at ?? '') > Date.parse(e.askedAt ?? ''));
}

/** The humanQA list with the open ask `q` retired; undefined when it is not open. */
export function retireAsk(task: HiveTask, q: string, now: string, note: string): HiveTask['humanQA'] | undefined {
  const openHere = (e: Ask): boolean => e.q === q && !e.a && !e.dismissedAt;
  if (!task.humanQA?.some(openHere)) return undefined;
  return task.humanQA.map((e) => (openHere(e) ? { ...e, dismissedAt: now, supersededBy: now, note } as Ask : e));
}

/** A question or a "junk ask" on a leftover merge ask closes it; the card stays where it is. True when closed. */
export function closeLeftoverAsk(hive: HiveManager, task: HiveTask, q: string, a: string): boolean {
  const e = task.humanQA?.find((x) => x.q === q && !x.dismissedAt);
  if (!e || !isLeftoverMergeAsk(task, e) || !(JUNK.test(a) || classifyAskAnswer(e, a) === 'question')) return false;
  const now = new Date().toISOString();
  const humanQA = retireAsk(task, q, now, `Closed: the card was already back with its worker. Lime replied: ${a.slice(0, 200)}`);
  if (humanQA && !hive.patchTask(task.id, { humanQA })) return false;
  hive.appendLog({ kind: 'merge-ask-closed', id: task.id, reason: 'leftover', answer: a.slice(0, 120) });
  return true;
}

function tierOfRun(tiers: ModelTiers, run: AgentModelEntry): Tier {
  return tierOfEntry(tiers, run) ?? TIERS.find((t) => tiers[t]?.some((e) => !!e.model && e.model === run.model)) ?? defaultTierFor(run.model);
}

/** The next session's tier: the one Lime failed (the card's last run, else its worker's seat), one up when he asks for a stronger agent. */
function limeEscalation(hive: HiveManager, task: HiveTask, a: string, at: string): HiveTask['escalation'] | undefined {
  const tiers = hive.modelTiersSource?.();
  const last = task.models?.[task.models.length - 1];
  const run = last ? { provider: last.provider, model: last.model } as AgentModelEntry : hive.currentEntrySource?.(cardOwner(task));
  if (!tiers || !run) return undefined;
  const failed = tierOfRun(tiers, run);
  const step = currentStep(task as never).number;
  const wanted = STRONGER.test(a) ? stepUp(failed) : failed;
  const tier = task.escalation?.step === step && task.escalation.tier ? higherTier(wanted, task.escalation.tier) : wanted;
  // The top tier alone could leave the card with nothing to run on, so a raise to top may fall back to the tier that failed.
  return { reason: `Lime failed the merge ask: ${a.replace(/\s+/g, ' ').slice(0, 200)}`, by: 'lime', at, source: 'send-back', step, tier, floor: tier === 'top' ? failed : tier, ...(run.model ? { from: run.model } : {}) };
}

/** Records Lime's non-approval of a merge ask on the card (the head is sent back, the tier is kept) and returns that patch.
 *  Undefined when the answer does not fail it: an approval, a question, a hedged answer, or an ask that is no merge ask. */
export function failMergeAsk(hive: HiveManager, task: HiveTask, q: string, a: string): Partial<HiveTask> | undefined {
  const e = task.humanQA?.find((x) => x.q === q && !x.dismissedAt);
  const action = liveAction(task, q);
  if (!e || task.status === 'done' || action?.pendingRebase || (!action && (!isMergeAskText(q) || isLeftoverMergeAsk(task, e)))) return undefined;
  const kind = classifyAskAnswer(e, a);
  if (kind !== 'change' && !(kind === 'ambiguous' && isPlainRejection(a)) && !(kind !== 'approve' && JUNK.test(a))) return undefined;
  const now = new Date().toISOString();
  const head = action?.head ?? hive.cardWorkHead(task) ?? lastMergedHead(task);
  const escalation = limeEscalation(hive, task, a, now);
  const patch: Partial<HiveTask> = {
    ...(head ? { sentBackHead: { head, at: now, by: 'lime', ...(isEvidenceOnly(a) ? { evidenceOnly: true as const } : {}) } } : {}),
    ...(escalation ? { escalation } : {})
  };
  // "Junk ask me?" reads as a question, which no intake records as the answer: it closes the ask here.
  const humanQA = e.a ? undefined : task.humanQA?.map((x) => (x === e ? { ...x, a, answeredAt: now } : x));
  hive.patchTask(task.id, { ...patch, ...(humanQA ? { humanQA } : {}) } as Partial<Omit<HiveTask, 'id'>>);
  hive.appendLog({ kind: 'merge-ask-failed', id: task.id, head: head ?? null, ...(escalation ? { tier: escalation.tier } : {}), evidenceOnly: isEvidenceOnly(a) });
  return patch;
}

/** A Lime escalation no session has run on yet, so a rework on the same card keeps it. */
export function unspentLimeEscalation(card: HiveTask): HiveTask['escalation'] | undefined {
  const e = card.escalation;
  return e?.by === 'lime' && e.step === currentStep(card as never).number && !card.models?.some((r) => Date.parse(r.start) > Date.parse(e.at)) ? e : undefined;
}
