'use strict';

/** A dropped outbox file (unparseable JSON, unknown recipient) must tell its sender,
 *  and a dropped done must also reach the Boss so a finished card is not stranded. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-drop-tells-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  const outbox = path.join(home, 'hive', 'agents', 'worker-1', 'outbox');
  return { hive, home, outbox };
}


/** Age a file's mtime past the outbox settle window, as if its writer finished long ago. */
function settled(file) {
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  return file;
}

const BAD = '{"to":"boss","act":"done","subject":"x","body":"unterminated, "oops": 1}';

test('malformed JSON informs the sender with file, reason, parse error, head and rewrite hint', async (t) => {
  const { hive, outbox } = await floor(t);
  fs.writeFileSync(path.join(outbox, 'note.json'), '{"to":"god","act":"inform" nope}', 'utf8');
  settled(path.join(outbox, 'note.json'));
  assert.equal(hive.routeOnce(), 0);
  const mail = hive.inbox('worker-1');
  assert.equal(mail.length, 1);
  assert.equal(mail[0].from, 'harness');
  assert.equal(mail[0].act, 'inform');
  assert.match(mail[0].subject, /note\.json/);
  assert.match(mail[0].body, /malformed-json/);
  assert.match(mail[0].body, /position|line \d+ column \d+|JSON/i);
  assert.match(mail[0].body, /"act":"inform" nope/);
  assert.match(mail[0].body, /valid JSON/);
  assert.equal(fs.existsSync(path.join(outbox, '.sent', 'bad-note.json')), true);
  assert.equal(hive.inbox('god-1').length, 0, 'a non-done drop does not wake the Boss');
});

test('the raw head in the notice is capped near 300 chars', async (t) => {
  const { hive, outbox } = await floor(t);
  fs.writeFileSync(path.join(outbox, 'long.json'), '{"x": ' + 'a'.repeat(5000), 'utf8');
  settled(path.join(outbox, 'long.json'));
  hive.routeOnce();
  const body = hive.inbox('worker-1')[0].body;
  assert.ok(body.length < 1200, `body ${body.length}`);
  assert.ok(!body.includes('a'.repeat(400)));
});

test('a dropped done also tells the Boss, naming the sender, file and owned card', async (t) => {
  const { hive, home, outbox } = await floor(t);
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'card-one', title: 't', status: 'doing', assignee: 'worker-1', notes: [], createdAt: 'x' }
  ] }), 'utf8');
  fs.writeFileSync(path.join(outbox, 'card-one-done.json'), BAD, 'utf8');
  settled(path.join(outbox, 'card-one-done.json'));
  hive.routeOnce();
  assert.equal(hive.inbox('worker-1').length, 1);
  const boss = hive.inbox('god-1');
  assert.equal(boss.length, 1);
  assert.equal(boss[0].from, 'harness');
  assert.match(boss[0].body, /worker-1/);
  assert.match(boss[0].body, /card-one-done\.json/);
  assert.match(boss[0].body, /card-one/);
});

test('a done-looking act in the raw text notifies the Boss even with a plain filename', async (t) => {
  const { hive, outbox } = await floor(t);
  fs.writeFileSync(path.join(outbox, 'd.json'), BAD, 'utf8');
  settled(path.join(outbox, 'd.json'));
  hive.routeOnce();
  assert.equal(hive.inbox('god-1').length, 1);
});

test('an unknown recipient informs the sender, and the drop stays logged', async (t) => {
  const { hive, outbox } = await floor(t);
  fs.writeFileSync(path.join(outbox, 'lost.json'), JSON.stringify({
    to: 'nobody-here', act: 'inform', subject: 'hi', body: 'b'
  }), 'utf8');
  hive.routeOnce();
  const mail = hive.inbox('worker-1');
  assert.equal(mail.length, 1);
  assert.equal(mail[0].from, 'harness');
  assert.match(mail[0].body, /nobody-here/);
  assert.match(mail[0].body, /no-inbox/);
  assert.ok(hive.logTail(200).some((e) => e.kind === 'drop' && e.reason === 'no-inbox'));
});
