'use strict';

// Card 3987: the WWR gate's EditMode lane goes through the Unity broker's system queue (unity-preflight), so it holds
// the broker's run cap and project lock. A red run still hands back its results; a cancelled gate withdraws its request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { brokerEditModeRunner } = loadTs('src/main/gtMergeSuite.ts');

const POLL_MS = 5;

function floor(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-broker-'));
  t.after(() => rmTree(root));
  const requests = path.join(root, 'unity-preflight', 'requests');
  /** Stands in for the broker: claims the one request and writes its results folder. */
  const broker = (files) => new Promise((resolve) => {
    const timer = setInterval(() => {
      const found = fs.existsSync(requests) ? fs.readdirSync(requests).filter((f) => f.endsWith('.json')) : [];
      if (!found.length) return;
      clearInterval(timer);
      const reqId = found[0].replace(/\.json$/, '');
      const request = JSON.parse(fs.readFileSync(path.join(requests, found[0]), 'utf8'));
      fs.unlinkSync(path.join(requests, found[0]));
      const dir = path.join(root, 'unity-preflight', 'results', reqId);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(files.outputs)) fs.writeFileSync(path.join(dir, name), text);
      fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: files.ok, reason: files.reason ?? null, logPath: files.outputs['unity.log'] ? path.join(dir, 'unity.log') : null }));
      resolve(request);
    }, POLL_MS);
  });
  return { root, requests, broker, run: brokerEditModeRunner(() => root, { pollMs: POLL_MS, ...options }), out: path.join(root, 'out.xml') };
}

test('a red EditMode run hands back its results and log, and never asks for -nographics', async (t) => {
  const f = floor(t);
  const [result, request] = await Promise.all([
    f.run('/wwr/tree', f.out),
    f.broker({ ok: false, reason: 'exit 2', outputs: { 'unity.log': 'Test run failed', 'editmode-results.xml': '<test-run total="2" failed="1"/>' } })
  ]);
  assert.equal(request.project, '/wwr/tree');
  assert.deepEqual(request.args.slice(0, 3), ['-runTests', '-testPlatform', 'EditMode']);
  assert.ok(!request.args.includes('-nographics'), 'MapPictureHdrTests fail under -nographics');
  assert.equal(result.log, 'Test run failed');
  assert.equal(fs.readFileSync(f.out, 'utf8'), '<test-run total="2" failed="1"/>');
});

test('a broker refusal with no log and no results rejects with its reason', async (t) => {
  const f = floor(t);
  const [outcome] = await Promise.all([
    f.run('/wwr/tree', f.out).then(() => 'resolved', (e) => e.message),
    f.broker({ ok: false, reason: 'unity-hold: gaming', outputs: {} })
  ]);
  assert.match(outcome, /unity-hold: gaming/);
});

test('a cancelled gate withdraws its unclaimed request', async (t) => {
  const f = floor(t);
  const abort = new AbortController();
  const run = f.run('/wwr/tree', f.out, abort.signal).then(() => 'resolved', (e) => e.message);
  await new Promise((r) => setTimeout(r, POLL_MS * 4));
  assert.equal(fs.readdirSync(f.requests).length, 1, 'the request is queued');
  abort.abort();
  assert.match(await run, /cancelled/);
  assert.equal(fs.readdirSync(f.requests).length, 0, 'the broker never sees it');
});

// Review send-back 1, items 2 and 4: the lane ends by itself when the broker never starts the request, and a gate
// abandoned after the claim stops the run and waits for it before the caller may touch the project folder.
test('a request the broker never claims is withdrawn after the claim wait', async (t) => {
  const f = floor(t, { claimWaitMs: POLL_MS * 4 });
  const outcome = await f.run('/wwr/tree', f.out).then(() => 'resolved', (e) => e.message);
  assert.match(outcome, /did not start it within/);
  assert.equal(fs.readdirSync(f.requests).length, 0, 'the request is withdrawn');
});

test('a claimed run that never reports ends after the result wait', async (t) => {
  const cancelled = [];
  const f = floor(t, { resultWaitMs: POLL_MS * 4, cancelSettleMs: POLL_MS * 4, cancel: (id) => { cancelled.push(id); return true; } });
  const run = f.run('/wwr/tree', f.out).then(() => 'resolved', (e) => e.message);
  await new Promise((r) => setTimeout(r, POLL_MS * 4));
  for (const name of fs.readdirSync(f.requests)) fs.unlinkSync(path.join(f.requests, name)); // the broker claims it
  assert.match(await run, /reported no result within/);
  assert.ok(cancelled.length > 0, 'the stuck run is cancelled in the broker');
});

test('a gate cancelled after the claim stops the run and waits for its result', async (t) => {
  const cancelled = [];
  let reqId = null;
  const f = floor(t, { cancel: (id) => {
    cancelled.push(id);
    // The broker kills Unity and reports a little later.
    if (cancelled.length === 3) {
      const dir = path.join(f.root, 'unity-preflight', 'results', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: false, reason: 'cancelled by its requester; the process group was killed' }));
    }
    return true;
  } });
  const abort = new AbortController();
  let settled = false;
  const run = f.run('/wwr/tree', f.out, abort.signal).then(() => 'resolved', (e) => e.message).finally(() => { settled = true; });
  await new Promise((r) => setTimeout(r, POLL_MS * 4));
  const [name] = fs.readdirSync(f.requests);
  reqId = name.replace(/\.json$/, '');
  fs.unlinkSync(path.join(f.requests, name)); // the broker claims it: Unity now runs in the project folder
  await new Promise((r) => setTimeout(r, POLL_MS * 4));
  abort.abort();
  await new Promise((r) => setTimeout(r, POLL_MS));
  assert.equal(settled, false, 'the lane holds the folder until Unity is gone');
  assert.match(await run, /cancelled/);
  assert.ok(cancelled.length >= 3 && cancelled.every((id) => id === reqId), JSON.stringify(cancelled));
});
