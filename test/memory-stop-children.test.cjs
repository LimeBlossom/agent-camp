'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { compactPalace } = loadTs('src/main/palaceCompact.ts');
const { ChildTracker } = loadTs('src/main/childTracker.ts');
const { MemoryManager } = loadTs('src/main/memory.ts');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (f, ms = 5000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };

function slowPython() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stopkids-'));
  const py = path.join(dir, 'fakepython');
  fs.writeFileSync(py, '#!/bin/sh\nsleep 60 &\nwait\n', { mode: 0o755 });
  const palace = path.join(dir, 'palace');
  fs.mkdirSync(palace);
  fs.writeFileSync(path.join(palace, 'chroma.sqlite3'), 'untouched');
  return { py, palace, file: path.join(palace, 'chroma.sqlite3') };
}

test('stop() ends a running compaction child and leaves the palace file untouched', async () => {
  const { py, palace, file } = slowPython();
  const m = new MemoryManager(() => os.tmpdir(), () => ({ enabled: false, model: 'minilm' }));
  let child;
  const run = compactPalace(palace, 0, py, (c) => { child = c; m.children.track(c); });
  await until(() => child && child.pid);
  assert.ok(alive(child.pid));
  m.stop();
  const r = await run;
  assert.strictEqual(r.ran, false);
  await until(() => !alive(child.pid));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'untouched');
});

test('stop() with no child is a no-op', () => {
  const m = new MemoryManager(() => os.tmpdir(), () => ({ enabled: false, model: 'minilm' }));
  assert.strictEqual(m.children.size, 0);
  m.stop();
  assert.strictEqual(m.children.size, 0);
});

test('a child that ignores SIGTERM is SIGKILLed after the grace', async () => {
  const t = new ChildTracker();
  const child = spawn('/bin/sh', ['-c', 'trap "" TERM; while :; do sleep 1; done'], { detached: true, stdio: 'ignore' });
  t.track(child);
  await new Promise((r) => setTimeout(r, 200));
  t.killAll(300);
  await until(() => !alive(child.pid), 4000);
  assert.strictEqual(t.size, 0);
});
