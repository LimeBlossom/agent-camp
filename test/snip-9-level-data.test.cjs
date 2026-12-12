'use strict';

// camp-snip-unity-level-data: a Unity snip also carries the level the window has
// open. The game publishes plain files into a `CampSnip` folder (Unity editor:
// <project>/Temp/CampSnip, player: <persistentDataPath>/CampSnip, which is the
// folder holding Player.log). Camp reads every file there, copies them into the
// snip folder under level-data/, and lists them in context.json. A missing or
// stale folder is reported there and never drops the snip.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const ctxMod = loadTs('src/main/snipContext.ts');
const { windowStack, collectSnipContext, SNIP_PUBLISH_DIR, SNIP_LEVEL_DATA_STALE_MS, SNIP_LEVEL_DATA_MAX_BYTES } = ctxMod;
const { fileSnipCard, SNIP_ATTACH_DIR, SNIP_LEVEL_DIR } = loadTs('src/main/snipCard.ts');
const { VALID_PROJECTS } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const HOME = '/home/lime';
const NOW = Date.parse('2026-11-29T18:00:00Z');
const RECT = { x: 100, y: 100, width: 300, height: 200 };
const PROJECT = '/g/ChillSeekers';
const EDITOR_DIR = `${PROJECT}/Temp/${'CampSnip'}`;
const BASE = `${HOME}/.config/unity3d`;
const PLAYER_DIR = `${BASE}/Test Studio/Chill Seekers/CampSnip`;
const MAP = '{"tiles":[1,2,3],"name":"holiday"}';

const EDITOR = {
  pid: 31337,
  props: '_NET_WM_NAME(UTF8_STRING) = "ChillSeekers - Unity"\nWM_CLASS(STRING) = "Unity", "Unity"\n_NET_WM_PID(CARDINAL) = 31337\n',
  procs: { '/proc/31337/comm': 'Unity\n', '/proc/31337/cmdline': ['/opt/Unity/Editor/Unity', '-projectpath', PROJECT].join('\0') + '\0' }
};
const PLAYER = {
  pid: 5150,
  props: '_NET_WM_NAME(UTF8_STRING) = "Chill Seekers"\nWM_CLASS(STRING) = "Chill Seekers", "Chill Seekers"\n_NET_WM_PID(CARDINAL) = 5150\n',
  procs: { '/proc/5150/comm': 'ChillSeekers.\n', '/proc/5150/cmdline': ['/g/build/ChillSeekers.x86_64'].join('\0') + '\0' }
};

// files: path -> text; mtimes: path -> ms; dirs: path -> entry names
function host(win, { files = {}, mtimes = {}, dirs = {} } = {}) {
  const reads = [];
  const lists = [];
  const deps = {
    campPid: 4242, home: HOME, userData: `${HOME}/.config/munder-difflin`, hiveRoot: null,
    now: () => NOW,
    run: async (cmd, args) => {
      if (cmd === 'xprop' && args[0] === '-root') return '_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x2\n';
      if (cmd === 'xwininfo') return '  Absolute upper-left X:  0\n  Absolute upper-left Y:  0\n  Width: 3440\n  Height: 1440\n  Map State: IsViewable\n';
      if (cmd === 'xprop') return win.props;
      throw new Error(`unexpected command ${cmd}`);
    },
    listDir: (p) => { lists.push(p); return dirs[p] ?? []; },
    readText: (p) => { reads.push(p); return Object.hasOwn(files, p) ? files[p] : Object.hasOwn(win.procs, p) ? win.procs[p] : null; },
    modifiedMs: (p) => (Object.hasOwn(mtimes, p) ? mtimes[p] : null)
  };
  return { deps, reads, lists };
}

const collect = async (deps) => collectSnipContext(await windowStack(deps), RECT, deps);

test('the publish folder is named CampSnip', () => {
  assert.equal(SNIP_PUBLISH_DIR, 'CampSnip');
  assert.equal(SNIP_LEVEL_DIR, 'level-data');
});

test('an editor snip reads every file in <project>/Temp/CampSnip', async () => {
  const { deps } = host(EDITOR, {
    dirs: { [EDITOR_DIR]: ['level.json', 'level.meta.json'] },
    files: { [`${EDITOR_DIR}/level.json`]: MAP, [`${EDITOR_DIR}/level.meta.json`]: '{"scene":"CreativeLevel"}' },
    mtimes: { [`${EDITOR_DIR}/level.json`]: NOW - 5000, [`${EDITOR_DIR}/level.meta.json`]: NOW - 5000 }
  });
  const ctx = await collect(deps);
  assert.equal(ctx.kind, 'unity');
  assert.equal(ctx.levelData.dir, EDITOR_DIR);
  assert.equal(ctx.levelData.missing, false);
  assert.deepEqual(ctx.levelData.files.map((f) => f.name), ['level.json', 'level.meta.json']);
  const f = ctx.levelData.files[0];
  assert.equal(f.text, MAP, 'the map must arrive byte for byte: no masking, no tail cap');
  assert.equal(f.modifiedAt, new Date(NOW - 5000).toISOString());
  assert.equal(f.stale, false);
});

test('a player snip reads CampSnip beside its Player.log', async () => {
  const { deps } = host(PLAYER, {
    dirs: {
      [BASE]: ['Test Studio'], [`${BASE}/Test Studio`]: ['Chill Seekers'],
      [PLAYER_DIR]: ['level.json']
    },
    files: { [`${PLAYER_DIR}/level.json`]: MAP },
    mtimes: { [`${PLAYER_DIR}/level.json`]: NOW - 1000 }
  });
  const ctx = await collect(deps);
  assert.equal(ctx.levelData.dir, PLAYER_DIR);
  assert.equal(ctx.levelData.files[0].text, MAP);
});

test('nothing published: the snip still has its logs and says the level data is missing', async () => {
  const { deps } = host(EDITOR, { files: { [`${HOME}/.config/unity3d/Editor.log`]: 'compile ok\n' } });
  const ctx = await collect(deps);
  assert.equal(ctx.logs.length, 1);
  assert.deepEqual(ctx.levelData, { dir: EDITOR_DIR, files: [], missing: true });
});

test('a file older than the stale limit is still copied, flagged stale', async () => {
  const { deps } = host(EDITOR, {
    dirs: { [EDITOR_DIR]: ['level.json'] },
    files: { [`${EDITOR_DIR}/level.json`]: MAP },
    mtimes: { [`${EDITOR_DIR}/level.json`]: NOW - SNIP_LEVEL_DATA_STALE_MS - 1 }
  });
  const f = (await collect(deps)).levelData.files[0];
  assert.equal(f.text, MAP);
  assert.equal(f.stale, true);
});

test('an unreadable file or folder is an entry in errors, never a throw', async () => {
  const { deps } = host(EDITOR, { dirs: { [EDITOR_DIR]: ['level.json', 'ok.json'] }, files: { [`${EDITOR_DIR}/ok.json`]: 'x' } });
  const real = deps.readText;
  deps.readText = (p) => { if (p.endsWith('level.json')) throw new Error('EACCES'); return real(p); };
  const ctx = await collect(deps);
  assert.deepEqual(ctx.levelData.files.map((f) => f.name), ['ok.json']);
  assert.ok(ctx.errors.some((e) => /level\.json.*EACCES/.test(e)), ctx.errors.join('|'));

  const { deps: deps2 } = host(EDITOR);
  deps2.listDir = () => { throw new Error('ENOTDIR'); };
  const ctx2 = await collect(deps2);
  assert.equal(ctx2.levelData.missing, true);
  assert.ok(ctx2.errors.some((e) => /CampSnip.*ENOTDIR/.test(e)), ctx2.errors.join('|'));
});

test('a file over the size cap is reported, not copied', async () => {
  const { deps } = host(EDITOR, {
    dirs: { [EDITOR_DIR]: ['big.json', 'level.json'] },
    files: { [`${EDITOR_DIR}/big.json`]: 'x'.repeat(SNIP_LEVEL_DATA_MAX_BYTES + 1), [`${EDITOR_DIR}/level.json`]: MAP }
  });
  const ctx = await collect(deps);
  assert.deepEqual(ctx.levelData.files.map((f) => f.name), ['level.json']);
  assert.ok(ctx.errors.some((e) => /big\.json.*too large/i.test(e)), ctx.errors.join('|'));
});

test('entry names that are not plain file names are never read', async () => {
  const { deps, reads } = host(EDITOR, { dirs: { [EDITOR_DIR]: ['../../Assets/secret.cs', '..', 'sub/x.json', 'level.json'] }, files: { [`${EDITOR_DIR}/level.json`]: MAP } });
  const ctx = await collect(deps);
  assert.deepEqual(ctx.levelData.files.map((f) => f.name), ['level.json']);
  assert.ok(!reads.some((p) => p.includes('..') || p.includes('sub/')), reads.join('|'));
});

test('non-Unity windows and Camp never have a CampSnip folder read', async () => {
  const other = { pid: 77, props: '_NET_WM_NAME(UTF8_STRING) = "xterm"\nWM_CLASS(STRING) = "xterm", "XTerm"\n_NET_WM_PID(CARDINAL) = 77\n', procs: { '/proc/77/comm': 'xterm\n', '/proc/77/cmdline': 'xterm\0' } };
  const { deps, lists } = host(other);
  deps.run = ((run) => async (cmd, args) => (cmd === 'journalctl' ? '' : run(cmd, args)))(deps.run);
  const ctx = await collect(deps);
  assert.equal(ctx.levelData, undefined);
  assert.ok(!lists.some((p) => p.includes('CampSnip')), lists.join('|'));
});

// --- filing ----------------------------------------------------------------

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-snip-level-'));
  t.after(() => rmTree(dir));
  return dir;
}

async function floor(t) {
  const home = tmp(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  return hive;
}

const withLevel = (levelData) => ({
  note: 'holiday map', png: Buffer.from('PNG'), now: new Date('2026-11-29T18:00:00Z'),
  context: { window: { title: 'ChillSeekers - Unity' }, kind: 'unity', unityProject: PROJECT, logs: [], errors: [], levelData }
});
const FOUND = { dir: EDITOR_DIR, missing: false, files: [{ name: 'level.json', text: MAP, modifiedAt: '2026-11-29T17:59:55.000Z', stale: false }] };

test('filing copies the level data into the snip folder and records it in context.json', async (t) => {
  const hive = await floor(t);
  const out = fileSnipCard(hive, withLevel(FOUND), { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true, out.error);
  const dir = path.join(hive.root(), SNIP_ATTACH_DIR, out.cardId);
  assert.equal(fs.readFileSync(path.join(dir, SNIP_LEVEL_DIR, 'level.json'), 'utf8'), MAP);
  const ctx = JSON.parse(fs.readFileSync(path.join(dir, 'context.json'), 'utf8'));
  assert.deepEqual(ctx.levelData, {
    dir: EDITOR_DIR, missing: false,
    files: [{ name: 'level.json', bytes: Buffer.byteLength(MAP), modifiedAt: '2026-11-29T17:59:55.000Z', stale: false, saved: `${SNIP_LEVEL_DIR}/level.json` }]
  });
  const card = hive.tasks().tasks.find((c) => c.id === out.cardId);
  assert.ok(card.attachments.some((a) => a.kind === 'level-data' && a.path === path.join(dir, SNIP_LEVEL_DIR, 'level.json')), JSON.stringify(card.attachments));
  assert.ok(card.description.includes(path.join(dir, SNIP_LEVEL_DIR)), 'the card does not point at the level data');
});

test('filing with missing level data still files, and the card says so', async (t) => {
  const hive = await floor(t);
  const out = fileSnipCard(hive, withLevel({ dir: EDITOR_DIR, files: [], missing: true }), { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true, out.error);
  const dir = path.join(hive.root(), SNIP_ATTACH_DIR, out.cardId);
  assert.ok(!fs.existsSync(path.join(dir, SNIP_LEVEL_DIR)), 'an empty level-data folder was made');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'context.json'), 'utf8')).levelData.missing, true);
  assert.match(hive.tasks().tasks.find((c) => c.id === out.cardId).description, /no level data/i);
});

test('a stale file is copied and the card says it is stale', async (t) => {
  const hive = await floor(t);
  const stale = { ...FOUND, files: [{ ...FOUND.files[0], stale: true }] };
  const out = fileSnipCard(hive, withLevel(stale), { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true, out.error);
  assert.match(hive.tasks().tasks.find((c) => c.id === out.cardId).description, /stale/i);
});

test('a hostile file name cannot write outside the snip folder', async (t) => {
  const hive = await floor(t);
  const evil = { ...FOUND, files: [{ ...FOUND.files[0], name: '../../../evil.txt' }, FOUND.files[0]] };
  const out = fileSnipCard(hive, withLevel(evil), { validProjects: VALID_PROJECTS });
  assert.equal(out.ok, true, out.error);
  assert.ok(!fs.existsSync(path.join(hive.root(), 'evil.txt')) && !fs.existsSync(path.join(hive.root(), SNIP_ATTACH_DIR, 'evil.txt')));
  assert.ok(fs.existsSync(path.join(hive.root(), SNIP_ATTACH_DIR, out.cardId, SNIP_LEVEL_DIR, 'level.json')));
});
