'use strict';

// Card 3427: held dones outlive a Camp restart. A base-check hold is not replayed (the check died); its sender is mailed once to resend.
// A review hold is restored so reviewPassed can still replay it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function mk(home) {
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker', name: 'Worker', provider: 'claude', cwd: home });
  rmTree(path.join(home, 'hive', '.git'));
  return hive;
}

test('base hold: restart mails the sender once and drops the hold; review hold is restored', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'held-restart-3427-'));
  t.after(() => rmTree(home));
  const a = await mk(home);
  a.heldDones.set('c1', [{ from: 'worker', full: '/x/out', archived: '/x/arch' }, { from: 'worker', full: '/x/out2', archived: '/x/arch2' }]);
  a.reviewHeldDones.set('c2', { from: 'worker', full: '/y/out', archived: '/y/arch', cardId: 'c2' });
  a.saveHeldState();
  const sent = [];
  const b = await mk(home);
  const orig = b.send.bind(b);
  b.send = (m, from) => { sent.push(m); return orig(m, from); };
  b.restoreHeldState();
  assert.equal(b.heldDones.size, 0);
  assert.equal(b.reviewHeldDones.get('c2').archived, '/y/arch');
  const resends = sent.filter((m) => /Resend done on c1/.test(m.subject));
  assert.equal(resends.length, 1);
  assert.equal(resends[0].to, 'worker');
  // A second restart mails nothing: the base hold was settled in the file.
  const c = await mk(home);
  const sent2 = [];
  c.send = (m) => { sent2.push(m); };
  c.restoreHeldState();
  assert.equal(sent2.length, 0);
  assert.equal(c.reviewHeldDones.has('c2'), true);
});
