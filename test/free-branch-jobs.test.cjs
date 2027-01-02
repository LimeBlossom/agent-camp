'use strict';

/**
 * Card camp-free-branch-of-finished-step, rule 5: a running job counts as using the folder the job runner started it
 * in, which the runner records as ranIn. Every job here is started by the real JobRunner; none of the running files is
 * written by hand.
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { put, commitFile, headName, busyFloor, heldJob, assertRefused, assertFreed } = require('../test-support/busy-holder-floor.cjs');

const running = (f) => JSON.parse(fs.readFileSync(f.jobFile(f.holder, { running: true }), 'utf8'));

/** Starts the queued job and waits until its process runs; a runner that ends it first fails the test. */
async function started(runner, job) {
  await runner.tick();
  await Promise.race([job.running(), runner.settled().then(() => { throw new Error('the job ended before it ran'); })]);
}

test('a started job records the folder it was given', async (t) => {
  const f = await busyFloor(t);
  const seen = path.join(f.home, 'seen.json');
  // The process itself reads its request, so the record is there before it starts.
  f.job(f.holder, { command: ['sh', '-c', 'cat "$1" > "$2"', 'sh', f.jobFile(f.holder, { running: true }), seen], cwd: f.elsewhere });
  const runner = f.runner();
  await runner.tick();
  await runner.settled();
  assert.equal(JSON.parse(fs.readFileSync(seen, 'utf8')).ranIn, f.elsewhere);
});

test("a started job with no folder records its agent's working folder", async (t) => {
  const f = await busyFloor(t);
  const first = path.join(f.home, 'first');
  fs.mkdirSync(first);
  await f.workspace(f.holder, first);
  const job = heldJob(t);
  f.job(f.holder, { command: job.command });
  const runner = f.runner({ activeCardsOf: () => [f.id] });
  await started(runner, job);
  await f.workspace(f.holder, f.elsewhere);
  const req = running(f);
  assert.equal(req.ranIn, first);
  assert.equal(req.cardId, f.id, 'the card filled in at launch stays too');
  await job.end();
  await runner.settled();
});

test('a running job holds only the folder the runner started it in', async (t) => {
  for (const inside of [true, false]) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    const job = heldJob(t);
    f.job(f.holder, { command: job.command, cwd: inside ? wt : f.elsewhere });
    const runner = f.runner();
    await started(runner, job);
    if (inside) await assertRefused(f, wt, 'the job runs in the wanted folder');
    else assert.equal(headName((await f.start()).cwd), f.branch, 'a job elsewhere holds nothing here');
    await job.end();
    await runner.settled();
    if (inside) await assertFreed(f, wt, 'the job has ended');
  }
});

test('a requeued job is placed by its request and not by its last run', async (t) => {
  const old = await busyFloor(t);
  const oldWt = await old.worktree(old.holder);
  old.job(old.holder, { cwd: old.elsewhere, ranIn: oldWt });
  assert.equal(headName((await old.start()).cwd), old.branch, 'an old run in the wanted folder holds nothing');

  const f = await busyFloor(t);
  const wt = await f.worktree(f.holder);
  const job = heldJob(t);
  f.job(f.holder, { command: job.command, cwd: wt, ranIn: f.elsewhere });
  await assertRefused(f, wt, 'queued for the wanted folder');
  const runner = f.runner();
  await started(runner, job);
  assert.equal(running(f).ranIn, wt, 'written anew at the launch');
  await job.end();
  await runner.settled();
  await assertFreed(f, wt, 'the job has ended');
});

/** A SplatSprites project at dir whose one export script says when it runs, then holds. */
function splatProject(dir, job) {
  commitFile(dir, 'Tools/SplatSprites/tools/export.py', '');
  commitFile(dir, 'Tools/SplatSprites/tools/hare.py', [
    'import sys', 'import export', 'clips = sys.argv[3:]',
    'open(' + JSON.stringify(job.began) + ', "w").write("up")', 'open(' + JSON.stringify(job.hold) + ').read()'
  ].join('\n') + '\n');
}

test('a splat export holds only a folder its spec names', async (t) => {
  for (const where of ['its project is the wanted folder', 'no project, and its agent works there', 'its project is elsewhere']) {
    const f = await busyFloor(t);
    const wt = await f.worktree(f.holder);
    const job = heldJob(t);
    const game = path.join(f.home, 'game');
    fs.cpSync(f.repo, game, { recursive: true });
    const held = where !== 'its project is elsewhere';
    splatProject(held ? wt : game, job);
    await f.workspace(f.holder, where.startsWith('no project') ? wt : f.elsewhere);
    const project = where.startsWith('no project') ? {} : { project: held ? wt : game };
    f.job(f.holder, { kind: 'splat', command: undefined, spec: { script: 'tools/hare.py', clips: ['idle'], ...project } });
    if (!held) {
      assert.equal(headName((await f.start()).cwd), f.branch, where);
      continue;
    }
    await assertRefused(f, wt, where + ', queued');
    const bwrap = path.join(f.home, 'bwrap');
    put(f.home, 'bwrap', '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
    fs.chmodSync(bwrap, 0o755);
    put(f.home, 'gpu0', '');
    const agent = () => ({ cwd: f.hive.workspaceOf(f.holder).cwd, extraDirs: [wt] });
    const runner = f.runner({ splat: { agent, busyReason: () => null, bwrap, gpuNodes: [path.join(f.home, 'gpu0')] } });
    await started(runner, job);
    assert.equal(running(f).ranIn, path.join(f.hiveRoot, 'agents', f.holder, 'job-results'), where + ': it runs in its results folder');
    f.patch({ branchHeldWait: undefined }); // a waiting card is not started, so ask again
    await assertRefused(f, wt, where + ', running');
    await job.end();
    await runner.settled();
    await assertFreed(f, wt, where + ', ended');
  }
});
