'use strict';

// Card 734: an accepted card whose merge met uncommitted edits in the main tree. waiting() drives the real path (done,
// review, accept, replay, dirty decline) on the review floor; beat() is one pass of the worker-wake beat's merge retry.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const review = require('./review-floor.cjs');
const { ID, A, quiet, pooled } = review;

const FILE = 'src/w1-task-a-0.txt'; // the file the worker's branch adds
const EDIT = "another session's uncommitted edit\n";

const put = (f, rel, text) => { fs.mkdirSync(path.dirname(path.join(f.repo, rel)), { recursive: true }); fs.writeFileSync(path.join(f.repo, rel), text); };
const dirty = (f) => put(f, FILE, EDIT);
const clean = (f) => fs.rmSync(path.join(f.repo, FILE), { force: true });
const edited = (f) => fs.readFileSync(path.join(f.repo, FILE), 'utf8');

const rows = async (f, kind) => (await f.logs()).filter((r) => r.kind === kind && r.id === ID);
const replays = async (f) => (await rows(f, 'review-accept-replayed')).length;
const declines = async (f) => (await rows(f, 'auto-merge-decline')).filter((r) => /dirty files in main tree/.test(r.reason)).length;
const set = (f, fields) => f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, ...fields } : c)));
const restart = async (f) => { f.hive.stopRouter?.(); await f.restart(); await f.hive.resumeReviewWaits(); await quiet(f); };

/** One beat, and everything it routed. */
const beat = async (f) => { f.hive.retryMergeWaits(); await quiet(f); };
const landed = async (f, head) => {
  await f.until(() => f.isDone(), 'the waiting merge to land');
  assert.ok(f.onBase(head), 'the accepted head merged');
  assert.equal(f.card().mergeWait, undefined, 'a closed card waits on nothing');
};

/** An accepted, pooled card whose merge found the main tree dirty: it holds mergeWait. */
async function waiting(t, opts) {
  const f = await pooled(t, opts);
  f.base0 = f.tip();
  f.head0 = f.head();
  dirty(f);
  f.workerMail0 = f.inbox('w1').length;
  f.bossMail0 = f.bossMails().length;
  f.report(f.accept());
  await f.until(async () => (await declines(f)) > 0, 'the dirty decline');
  await quiet(f);
  assert.equal(f.card().mergeWait?.head, f.head0, 'the accepted done waits for the main tree');
  return f;
}
const waits = (f) => assert.equal(f.card().mergeWait?.head, f.head0, 'the card still waits for the main tree');
const ended = (f, why) => assert.equal(f.card().mergeWait, undefined, why ?? 'the wait ended');
/** The tree is clean and the beat runs, but nothing may merge. */
const landsNothing = async (f) => {
  const before = await replays(f);
  clean(f);
  await beat(f);
  assert.equal(await replays(f), before, 'no done was replayed');
  assert.equal(f.tip(), f.base0, 'nothing merged');
};

module.exports = { ...review, FILE, EDIT, put, dirty, clean, edited, rows, replays, declines, set, restart, beat, landed, waiting, waits, ended, landsNothing };
