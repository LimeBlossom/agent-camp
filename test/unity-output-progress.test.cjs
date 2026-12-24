'use strict';
// reel581-floor and reel581-fire were killed as stalled while still writing stills into their results folder:
// the stall watch only looked at unity.log, console.log and Library.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { installFakeDisk } = require('../test-support/unity-fake-disk.cjs');

const { runQuietVerdict, lastRunProgressMs } = loadTs('src/main/unityBroker.ts');

const START = Date.parse('2026-12-22T21:00:00Z');
const MIN = 60_000;
const NOW = START + 17 * MIN;
const STALL = 15;
const HUNG = 2;

/** A run quiet in unity.log and Library since its start. */
function run(t, name, logText = 'capturing\n') {
  const disk = installFakeDisk(t, START);
  // The fake's readSync reads nothing; the shutdown line is read through the log tail.
  let open = '';
  disk.openSync = (f) => { open = f; return 99; };
  disk.readSync = (fd, buf, offset, length, position) => Buffer.from(disk.readFileSync(open, 'utf8')).copy(buf, offset, position, position + length);
  const results = `/fake/${name}/results`;
  const project = `/fake/${name}/project`;
  disk.mkdirSync(results, { recursive: true });
  disk.mkdirSync(path.join(project, 'Library'), { recursive: true });
  disk.writeFileSync(path.join(results, 'unity.log'), logText);
  const put = (file, atMs) => {
    const full = path.join(results, file);
    disk.mkdirSync(path.dirname(full), { recursive: true });
    disk.writeFileSync(full, 'x');
    disk.utimesSync(full, atMs / 1000, atMs / 1000);
  };
  return { results, project, put, verdict: () => runQuietVerdict(results, project, START, NOW, HUNG, STALL) };
}

test('a still written into the results folder is progress', (t) => {
  const r = run(t, 'reel581-floor');
  assert.equal(r.verdict(), 'stall');
  r.put('floor/frames/f0042.png', NOW - MIN);
  assert.equal(r.verdict(), null);
  assert.equal(lastRunProgressMs(r.results, r.project, START, NOW), NOW - MIN);
});

test('a run still writing after its shutdown line is not hung', (t) => {
  const r = run(t, 'reel581-fire', 'Cleanup mono\n');
  assert.equal(r.verdict(), 'hung');
  r.put('fire.mp4', NOW - MIN);
  assert.equal(r.verdict(), null);
});

test('the harness own files in the results folder are not progress', (t) => {
  const r = run(t, 'harness-only');
  for (const f of ['owner.json', 'result.json', 'boss-watch.json']) r.put(f, NOW - MIN);
  assert.equal(r.verdict(), 'stall');
});
