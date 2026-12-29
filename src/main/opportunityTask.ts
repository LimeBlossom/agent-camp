/**
 * Starts a card from the Opportunities page: for a listed step, or for related work Lime describes, which joins the
 * opportunity as a new step. Either way the step carries the card, so it finishes when the card closes. The Boss routes it.
 */
import type { HiveManager, HiveTask } from './hive';
import { getValidProjects } from './campTools';
import { cardList, changeOpportunityNow, readOpportunities } from './opportunityStore';
import { boardProject } from './snipCard';
import { deadlineText, localDay, opportunityViews } from '../shared/opportunities';
import { snipTitle } from '../shared/snip';
import { DEFAULT_PRIORITY } from '../shared/taskPriority';

export type StartTaskResult = { ok: true; cardId: string } | { ok: false; error: string };

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** `request` is an OpportunityTaskRequest, unchecked because it comes over IPC. */
export function startOpportunityTask(hive: HiveManager, request: unknown, now = new Date()): StartTaskResult {
  const root = hive.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  const raw = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>;
  const stepId = text(raw.stepId);
  const note = text(raw.note);
  if (!stepId && !note) return { ok: false, error: 'say what the task is' };

  const cards = cardList(hive.tasks());
  const state = readOpportunities(root);
  const view = opportunityViews(state, cards, localDay(now)).find((v) => v.id === raw.opportunityId);
  if (!view) return { ok: false, error: `unknown opportunity: ${text(raw.opportunityId)}` };
  if (view.phase !== 'open') return { ok: false, error: `"${view.title}" is ${view.phase}` };
  const step = stepId ? view.steps.find((s) => s.id === stepId) : undefined;
  if (stepId && !step) return { ok: false, error: `no step ${stepId} on this opportunity` };
  if (step && !step.startable) return { ok: false, error: step.done ? 'this step is already done' : `card ${step.cardId} already does this step` };

  // A step keeps the id of a deleted card, and a change naming that id is matched to that step: never hand it out again.
  const taken = new Set<unknown>([...cards.map((t) => (t as { id?: unknown } | null)?.id), ...state.steps.map((s) => s.cardId)]);
  const isTaken = (id: string): boolean => taken.has(id) || !!hive.doneArchiveIndex()?.has(id);
  const base = `opportunity-${view.id}`;
  let id = base;
  for (let n = 2; isTaken(id); n++) id = `${base}-${n}`;

  const title = step ? step.title : snipTitle(note, '');
  const godId = hive.registry().godId ?? 'god';
  const when = view.closes ? `which closes ${view.closes}` : `which has ${deadlineText(view)}`;
  const card = {
    id, title,
    description: [
      step ? `Do this step: ${step.title}` : `Lime: ${note}`,
      `For the opportunity "${view.title}" (${view.id}), ${when}. Finish by ${step?.due ?? view.day}.`,
      view.url ? `Opportunity link: ${view.url}` : '',
      view.notes ? `Opportunity notes: ${view.notes}` : ''
    ].filter(Boolean).join('\n\n'),
    assignee: godId,
    project: boardProject(view.project ?? '', getValidProjects(root)),
    status: 'todo',
    dependsOn: [],
    priority: DEFAULT_PRIORITY,
    createdAt: now.toISOString()
  } as HiveTask;
  if (!hive.addTask(card)) return { ok: false, error: `could not add card ${id} to tasks.json` };

  const linked = link();
  if (!linked.ok) {
    // An unlinked card would leave the step startable, so a retry would file the work twice.
    hive.deleteTask(id);
    return { ok: false, error: linked.error ?? 'could not link the card to the opportunity' };
  }
  hive.send({
    to: godId, act: 'inform',
    subject: `Opportunity task filed as ${id}: ${title}`,
    body: `Lime started ${id} from the opportunity "${view.title}" (${view.id}), ${when}. It is already linked there as a step. It is yours for now: check its project, set its assignee and priority, then route it.`
  }, 'human');
  return { ok: true, cardId: id };

  function link(): { ok: boolean; error?: string } {
    const change = step ? { id: step.id, owner: 'camp', cardId: id } : { title, owner: 'camp', cardId: id };
    try {
      return changeOpportunityNow(root!, { id: view!.id, steps: [change] }, 'human', {
        // The new card is added by hand: during an archive run addTask queues it, and the ledger does not show it yet.
        tasks: () => ({ tasks: [...cards, card] }),
        log: (entry) => hive.appendLog(entry)
      }, now);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
