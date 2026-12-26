/** What a prepared merge goes through before its suite runs: its rebase conflict resolved, then its built files made. HiveManager calls these with itself as `this`. */
import type { CampSuiteEvidence } from './campMergeSuite';
import { builtFilesFor, withBuiltFiles } from './gateBuiltFiles';
import { gateResolutionsOf, standingResolutions, withGateRebase, withGateResolution } from './gateResolution';
import type { prepareQueuedCampSuite, QueuedCampSuite } from './harnessFfMerge';
import type { HiveManager } from './hive';
import { GATE_RESOLVE_FORK_AGE_MAX_MS, GATE_STACK_NOTES_KEPT, type GateConflictStack, type HiveTask } from './hiveTypes';

/** The candidate the suite runs on: a prepare's result with its conflict resolved, then the repo's committed build outputs
 *  built from the merged source. Every path to a gate run goes through here, so no candidate lands one side's copy of them. */
export async function resolveConflictAtGate(this: HiveManager, plan: QueuedCampSuite, prepared: ReturnType<typeof prepareQueuedCampSuite>, cardId: string | undefined, agentId?: string, stack?: GateConflictStack): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
  if (cardId && prepared.movedFrom) this.patchTask(cardId, { gateRebases: withGateRebase(this.cardRecord(cardId), { from: prepared.movedFrom, to: prepared.candidate }) } as Partial<Omit<HiveTask, 'id'>>);
  const build = builtFilesFor(this, plan);
  // The resolve joins a copy of the stack: a member whose build then declines or throws must not be what the next one resolves onto.
  const joined = stack && { ...stack, members: [...stack.members], notes: [...stack.notes] };
  const resolved = await resolveRebaseConflict.call(this, plan, prepared, cardId, build?.files ?? [], agentId, joined);
  const out = build ? await withBuiltFiles(this, plan, resolved, build, { ...(cardId ? { cardId } : {}), ...(agentId ? { agentId } : {}) }) : resolved;
  if (!stack || !joined || 'rebaseFailure' in out) return out;
  // The next member of the stack resolves onto what this one lands, unless this one was resolved off the stack.
  if (build && prepared !== resolved && out.candidate !== joined.tip && (!stack.tip || out.base === stack.tip)) {
    joined.tip = out.candidate;
    if (!joined.members.includes(plan.branch)) joined.members.push(plan.branch);
  }
  stack.tip = joined.tip;
  stack.members = joined.members;
  stack.notes = joined.notes;
  return out;
}

/** A prepare that stopped on a real conflict gets it resolved here, on a scratch copy, before the suite runs: a resolver and a
 *  reviewer subagent started by the gate, no trip through the card system. A resolution the card already holds for these exact
 *  tips is reused (a restart between resolution and merge). Anything else returns the original failure with the reason added,
 *  so the existing send-back runs unchanged. */
async function resolveRebaseConflict(this: HiveManager, plan: QueuedCampSuite, prepared: ReturnType<typeof prepareQueuedCampSuite>, cardId: string | undefined, builtFiles: readonly string[], agentId?: string, stack?: GateConflictStack): Promise<ReturnType<typeof prepareQueuedCampSuite>> {
  if (!('rebaseFailure' in prepared) || !prepared.conflict) return prepared;
  const { repo, target, branch } = plan;
  const startedAt = Date.now();
  const files = prepared.conflict.files;
  const who = { branch, target, ...(cardId ? { card: cardId } : {}), ...(agentId ? { agentId } : {}) };
  const declined = (reason: string, durationMs = Date.now() - startedAt): CampSuiteEvidence => {
    this.appendLog({ kind: 'gate-conflict-failed', ...who, files, durationMs, reason });
    const { conflict: _spent, ...rest } = prepared;
    return { ...rest, rebaseFailure: `${prepared.rebaseFailure} Camp tried to resolve the conflict at the gate and could not: ${reason}` };
  };
  const tip = async (ref: string): Promise<string> => (await this.asyncGit(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).stdout.trim();
  try {
    const [base, original] = await Promise.all([tip(`refs/heads/${target}`), tip(`refs/heads/${branch}`)]);
    if (!base || !original) return declined('could not read the branch and target tips');
    const mine = standingResolutions(gateResolutionsOf(cardId ? this.cardRecord(cardId) : null), builtFiles).filter((r) => r.original === original);
    const held = mine.filter((r) => r.base === base).pop();
    if (held && await tip(held.resolved)) {
      this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: held.files, durationMs: Date.now() - startedAt, resolved: held.resolved, original, reused: true });
      return { repo, base, candidate: held.resolved, rebasedFrom: original, resolution: held };
    }
    // Resolved on another base (the target moved, or it was resolved on a stack): its own commits are replayed here, and only a new conflict goes back to the resolver.
    const prior = mine[mine.length - 1];
    const carried = prior && cardId ? await this.gateResolutionCarrier(repo, base, prior, { git: this.asyncGit, now: Date.now }, builtFiles) : null;
    if (carried && cardId) {
      this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: carried.files, durationMs: Date.now() - startedAt, resolved: carried.resolved, original, reused: true, carriedFrom: prior.resolved });
      this.patchTask(cardId, { gateResolutions: withGateResolution(this.cardRecord(cardId), carried) } as Partial<Omit<HiveTask, 'id'>>);
      return { repo, base, candidate: carried.resolved, rebasedFrom: original, resolution: carried };
    }
    // Built files need no agent, so what refuses an agent run stops the branch only when another file conflicts.
    const agentNeeded = files.some((f) => !builtFiles.includes(f));
    let agentRefusal: string | undefined;
    const forkPoint = (await this.asyncGit(repo, ['merge-base', base, original])).stdout.trim();
    if (forkPoint) {
      const [forkAt, baseAt] = (await this.asyncGit(repo, ['show', '-s', '--format=%ct', forkPoint, base])).stdout.trim().split('\n').map(Number);
      const behindMs = (baseAt - forkAt) * 1000;
      if (behindMs > GATE_RESOLVE_FORK_AGE_MAX_MS) agentRefusal = `the branch forked from ${target} ${Math.round(behindMs / 3_600_000)} h before its tip, too far behind to resolve at the gate; rebase it onto ${target} and send a new done`;
    }
    const refused = cardId ? (this.cardRecord(cardId) as HiveTask | null)?.suiteDecline : undefined;
    if (!agentRefusal && refused && refused.head === original && !refused.failing.length) agentRefusal = `the gate already failed to land this head (${original.slice(0, 8)}); rebase it onto ${target} and send a new done`;
    if (agentRefusal && agentNeeded) return declined(agentRefusal);
    const onto = stack?.tip && await tip(stack.tip) ? stack.tip : base;
    const outcome = await this.gateConflictResolver({ repo, target, branch, base: onto, original, ...(onto !== base && stack?.notes.length ? { earlier: [...stack.notes] } : {}), ...(builtFiles.length ? { builtFiles } : {}), ...(agentRefusal ? { agentRefusal } : {}) }, { git: this.asyncGit, agent: this.gateConflictAgent, now: Date.now });
    if (!outcome.ok) return declined(outcome.reason, outcome.durationMs);
    const resolution = outcome.plan.resolution;
    if (resolution) {
      this.appendLog({ kind: 'gate-conflict-resolved', ...who, files: resolution.files, durationMs: outcome.durationMs, rounds: outcome.rounds, resolved: resolution.resolved, original, verdict: resolution.verdict.why, ...(onto !== base ? { stackedOn: [...(stack?.members ?? [])] } : {}) });
      if (stack) {
        stack.tip = resolution.resolved;
        stack.members.push(branch);
        stack.notes.push(...(outcome.notes ?? []).map((note) => `${branch}: ${note}`));
        stack.notes.splice(0, Math.max(0, stack.notes.length - GATE_STACK_NOTES_KEPT));
      }
      if (cardId) {
        this.patchTask(cardId, { gateResolutions: withGateResolution(this.cardRecord(cardId), resolution) } as Partial<Omit<HiveTask, 'id'>>);
        try { this.appendCardNote(cardId, `Camp gate resolved a rebase conflict in ${resolution.files.join(', ')} when landing ${branch} onto ${target} (${resolution.resolved.slice(0, 8)} from ${original.slice(0, 8)}); a reviewer subagent passed the resolution and the suite ran on it. Your branch ref is unchanged and the resolved commits are what landed.`); } catch { /* the log and the record say it */ }
      }
    }
    return outcome.plan;
  } catch (error) {
    return declined(error instanceof Error ? error.message : String(error));
  }
}
