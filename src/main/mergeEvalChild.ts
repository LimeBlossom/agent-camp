import { handleHarnessFfMerge, prepareQueuedCampSuite } from './harnessFfMerge';
import { mergePreflightInPlace } from './mergePreflight';
import type { MergeEvalRequest, MergeEvalReply, LandCall } from './mergeEvalHost';

// The router's merge evaluation process (card 3045). Camp forks it once with ELECTRON_RUN_AS_NODE, so nothing here or
// in what it imports may load electron. Its git runs with spawnSync here, where a wait blocks no Camp thread. Requests
// arrive over ipc; a merge evaluation runs start to end before the next message is read, so merges never overlap.
// What this process runs (git, the suite, npm) must not inherit Electron's run-as-node switch.
delete process.env.ELECTRON_RUN_AS_NODE;
const failed = (id: number, e: unknown): MergeEvalReply => ({ id, ok: false, error: e instanceof Error ? e.stack ?? e.message : String(e) });
process.on('message', (req: MergeEvalRequest) => {
  let value: unknown;
  try { value = evaluate(req); } catch (e) { process.send?.(failed(req.id, e)); return; }
  Promise.resolve(value).then((v) => process.send?.({ id: req.id, ok: true, value: v }), (e: unknown) => process.send?.(failed(req.id, e)));
});
// Camp quit or crashed: nothing is left to answer.
process.on('disconnect', () => process.exit(0));

function evaluate(req: MergeEvalRequest): unknown {
  if (req.op === 'preflight') {
    // The caller's onSuiteFlake cannot cross ipc: the flakes ride back with the result and the host replays them.
    const flakes: { file: string; test: string }[] = [];
    return mergePreflightInPlace({ ...req.input, onSuiteFlake: (f) => { flakes.push(f); } }).then((result) => ({ result, flakes }));
  }
  if (req.op === 'prepareSuite') {
    const { plan, workerIdle } = req.input;
    return prepareQueuedCampSuite(plan, undefined, workerIdle === undefined ? undefined : () => workerIdle);
  }
  const i = req.input;
  // The land sinks file an ASK ME and log rows in Camp; they are recorded here and replayed there in order.
  const land: LandCall[] = [];
  const result = handleHarnessFfMerge(i.sender, i.msg, i.tasks, {
    repos: i.repos,
    bases: i.bases,
    suites: i.suites,
    ruleSkips: i.ruleSkips,
    localOnlyAgents: i.localOnlyAgents,
    land: { ask: (question, cardId, scope) => { land.push({ kind: 'ask', question, cardId, scope }); }, log: (entry) => { land.push({ kind: 'log', entry }); } }
  }, i.roster, i.closing, i.campSuite, i.dryRun, i.expectedHead, i.wakeCardIds);
  return { result, land };
}
