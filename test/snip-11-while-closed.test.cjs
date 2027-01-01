'use strict';

// The snip hotkey while Camp is closed: Cinnamon holds the shortcut, tools/camp-snip hands the press to a
// running Camp or snips without one, and a snip taken without Camp is filed when Camp next runs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { cinnamonSnipKey, desktopShortcuts, gtkBinding, listenForSnips } = loadTs('src/main/snipDesktopKey.ts');
const { queueSnip, fileQueuedSnips, SNIP_QUEUE_DIR } = loadTs('src/main/snipQueue.ts');
const { fileSnipCard } = loadTs('src/main/snipCard.ts');
const { gtkAccelerators } = loadTs('src/shared/snip.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const SCRIPT = path.join(__dirname, '..', 'tools', 'camp-snip');

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

/** gsettings over a map, printing values the way the real one does. */
function fakeGsettings(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  const run = ([verb, schema, key, value]) => {
    const at = `${schema.split('custom-keybindings/')[1] ?? ''}${key}`;
    if (verb === 'get') return `${store.get(at) ?? (key === 'name' || key === 'command' ? "''" : '@as []')}\n`;
    writes.push(at);
    if (verb === 'reset') store.delete(at);
    else store.set(at, value.replace(/"/g, "'"));
    return '';
  };
  return { store, writes, run };
}

test('the shortcut GTK is given reads back as the one asked for', () => {
  assert.equal(gtkBinding('Shift+F12'), '<Shift>F12');
  for (const acc of ['Shift+F12', 'Ctrl+Alt+Shift+K', 'Super+5', 'Ctrl+/', 'Shift+PrintScreen', 'Alt+Home']) {
    assert.deepEqual(gtkAccelerators(gtkBinding(acc)), [acc]);
  }
  assert.equal(gtkBinding('MediaPlayPause'), null);
});

test('binding adds one custom<number> entry beside the others and changes custom-list, which is what Cinnamon watches', () => {
  const g = fakeGsettings({ 'custom-list': "['custom0']", 'custom0/command': "'kitty'", 'custom0/binding': "['<Super>t']" });
  const key = cinnamonSnipKey('/repo/tools/camp-snip', '/run/user/1000/s.sock', g.run);
  assert.equal(key.bind('Shift+F12'), true);
  assert.equal(g.store.get('custom1/command'), "'/repo/tools/camp-snip /run/user/1000/s.sock'");
  assert.equal(g.store.get('custom1/binding'), "['<Shift>F12']");
  assert.equal(g.store.get('custom-list'), "['custom0', 'custom1', '__dummy__']");
  assert.equal(g.writes.at(-1), 'custom-list', 'the list must change after the entry is complete');

  const before = g.writes.length;
  key.bind('Shift+F12');
  assert.equal(g.writes.length, before, 'a Camp start with nothing to change writes nothing');

  key.bind('Shift+F11');
  assert.equal(g.store.get('custom1/binding'), "['<Shift>F11']");
  assert.equal(g.store.get('custom-list'), "['custom0', 'custom1']", 'the list did not change, so Cinnamon would keep the old key');

  key.unbind();
  assert.equal(g.store.get('custom-list'), "['custom0', '__dummy__']");
  assert.equal(g.store.has('custom1/command'), false);
  assert.equal(g.store.get('custom0/command'), "'kitty'");
});

test('without a Cinnamon key, or when gsettings fails, the shortcut falls back to globalShortcut', () => {
  for (const key of [() => null, () => ({ bind() { throw new Error('no schema'); }, unbind() {} }), () => ({ bind: () => false, unbind() {} })]) {
    const live = new Map();
    const api = desktopShortcuts({ register: (a, cb) => { live.set(a, cb); return true; }, unregister: (a) => live.delete(a) }, key, () => assert.fail('nothing to listen for'), () => {});
    assert.equal(api.register('Shift+F12', () => {}), true);
    assert.deepEqual([...live.keys()], ['Shift+F12']);
    api.unregister('Shift+F12');
    assert.equal(live.size, 0);
  }
});

/** camp-snip with a stand-in for the AppImage that records its arguments, and an `import` that writes a frame. */
async function press(t, socket) {
  const dir = tmp(t, 'camp-snip-run-');
  const out = path.join(dir, 'args');
  const app = path.join(dir, 'app');
  fs.writeFileSync(app, `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\nfor a; do case $a in --snip-frame=*) cat "\${a#--snip-frame=}" >> '${out}';; esac; done\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'import'), '#!/bin/sh\nfor a; do f=$a; done\nprintf FRAME > "${f#bgra:}"\n', { mode: 0o755 });
  const child = spawn(SCRIPT, [socket], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CAMP_SNIP_APP: app, CAMP_TMPDIR: dir }, stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  return fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null;
}

test('a running Camp gets the press and nothing else starts', async (t) => {
  const socket = path.join(tmp(t, 'camp-snip-sock-'), 's');
  let presses = 0;
  const server = listenForSnips(socket, () => { presses++; }, () => {});
  t.after(() => server.close());
  await once(server, 'listening');
  assert.equal(await press(t, socket), null, 'the standalone snip opened beside a running Camp');
  assert.equal(presses, 1);
});

test('with Camp closed the snip opens on its own, with the screen captured at the press', async (t) => {
  const socket = path.join(tmp(t, 'camp-snip-sock-'), 's');
  fs.writeFileSync(socket, '');
  const args = await press(t, socket);
  assert.match(args ?? '', /^--snip\n--snip-frame=.*\nFRAME$/);
});

const CONTEXT = { window: { id: '0x2', title: 'Some Game' }, kind: 'other', logs: [{ source: 'Player.log', text: 'boom' }], errors: [] };
const SNIP = { note: 'Jump is broken', png: Buffer.from('PNGDATA'), context: CONTEXT, now: new Date('2026-12-31T20:15:02Z'), mode: 'start', priority: 'high' };

test('a snip queued while Camp was closed becomes the same card a live snip would', async (t) => {
  const home = tmp(t, 'camp-snip-queue-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  assert.deepEqual(queueSnip(hive.root(), SNIP), { ok: true, cardId: 'snip-20261231-201502' });
  assert.equal((hive.tasks().tasks ?? []).length, 0, 'the closed-Camp snip wrote the board itself');

  fileQueuedSnips(hive.root(), (input) => fileSnipCard(hive, input), () => {});
  const card = hive.tasks().tasks.find((c) => c.id === 'snip-20261231-201502');
  assert.equal(card.title, 'Jump is broken');
  assert.equal(card.priority, 'high');
  assert.equal(card.createdAt, '2026-12-31T20:15:02.000Z', 'dated by the snip, not by when Camp opened');
  assert.equal(fs.readFileSync(card.attachments[0].path, 'utf8'), 'PNGDATA');
  assert.equal(hive.inbox('god-1').length, 1);

  fileQueuedSnips(hive.root(), (input) => fileSnipCard(hive, input), () => {});
  assert.equal(hive.tasks().tasks.length, 1, 'a filed snip was filed again');
});

test('an unreadable queued snip is set aside, and one that cannot be filed yet stays queued', (t) => {
  const root = tmp(t, 'camp-snip-bad-');
  const queue = path.join(root, SNIP_QUEUE_DIR);
  fs.mkdirSync(path.join(queue, 'a-bad'), { recursive: true });
  queueSnip(root, SNIP);
  const seen = [];
  fileQueuedSnips(root, (input) => { seen.push(input.note); return { ok: false, error: 'board busy' }; }, () => {});
  assert.deepEqual(seen, ['Jump is broken']);
  assert.deepEqual(fs.readdirSync(path.join(queue, '.failed')), ['a-bad']);
  assert.equal(fs.readdirSync(queue).filter((n) => !n.startsWith('.')).length, 1);
});
