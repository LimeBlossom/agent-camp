'use strict';
// Card camp-old-value-check: every place of the old value search, with the old value planted as file text, file name, folder
// name, link target and database row. A plant may end as found, history or not searched. One that ends as nothing fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../test-support/agent-rename-floor.cjs');
const { OTHER } = F;

const [FOUND, HISTORY, UNREAD, UNCOUNTED, CLEAN] = ['found', 'history', 'not searched', 'listed as not counted', 'CLEAN'];
const KINDS = ['text', 'file name', 'folder name', 'link target'];
const all = (want) => ({ text: want, 'file name': want, 'folder name': want, 'link target': want });
const LIVE = all(FOUND);
/** A link is changed by whoever moves its target, so it counts in a history folder too. */
const OLD_FILES = { ...all(HISTORY), 'link target': FOUND };
/** Folders the search never opens: their names are read, their files are not. */
const NEVER_OPENED = { ...all(HISTORY), text: UNREAD };
/** Of these the folder names are live ids. */
const NEVER_OPENED_NAMED = { ...NEVER_OPENED, 'folder name': FOUND };

const jsonNote = (file) => (value) => { F.change(file, (v) => { if (Array.isArray(v)) v.push({ note: value }); else v.note = value; }); return file; };
/** A place that is one file with a fixed name: the file itself becomes the link. */
const fixedLink = (f, file) => (value) => {
  const moved = path.join(f.root, 'moved', value, path.basename(file));
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(file, moved);
  fs.symlinkSync(moved, file);
  return file;
};
const row = (file, sql, args) => (value) => { F.db(file, [[sql, args(value)]]); return file; };

/** Where each place is planted. `dir` takes all four kinds; `own` replaces one; `rows` are database rows. */
const spots = (f) => {
  const { places: p, hive, harnessHome, home, userData, file } = f;
  const agent = f.agent(OTHER);
  const state = path.join(agent, '.codex', 'state_5.sqlite');
  const meta = 'INSERT INTO embedding_metadata (id, key, string_value) VALUES (?, ?, ?)';
  return {
    repo: [{ dir: path.join(f.campRepo, 'docs'), want: LIVE }, { dir: path.join(f.project, 'docs'), want: LIVE }],
    hive: [{ dir: hive, want: LIVE }, { dir: path.join(hive, 'bin'), want: LIVE }, { dir: path.join(hive, 'research'), want: OLD_FILES }],
    roster: [{ dir: harnessHome, covers: file.roster, want: LIVE, own: { text: jsonNote(file.roster), 'link target': fixedLink(f, file.roster) } }],
    config: [{ dir: userData, covers: file.config, want: LIVE, own: { text: jsonNote(file.config), 'link target': fixedLink(f, file.config) } }],
    'agent-folders': [
      { dir: agent, want: LIVE, own: { text: jsonNote(path.join(agent, 'settings.json')) }, count: { 'file name': HISTORY, 'folder name': HISTORY }, detail: { 'file name': HISTORY, 'folder name': HISTORY } },
      { dir: path.join(agent, '.codex'), want: { ...OLD_FILES, text: FOUND }, own: { text: (value) => { const at = path.join(agent, '.codex', 'config.toml'); fs.appendFileSync(at, 'x = "' + value + '"\n'); return at; } } },
      { dir: path.join(agent, 'research'), want: OLD_FILES, detail: all(UNCOUNTED) },
      { dir: path.join(hive, 'agents'), want: { ...LIVE, text: HISTORY }, detail: { text: UNCOUNTED } }
    ],
    scratch: [{ dir: p.scratchRoot, want: LIVE }, { dir: path.join(p.scratchRoot, OTHER), want: LIVE }, { dir: path.join(p.scratchRoot, OTHER, 'art', 'deep'), want: LIVE },
      { dir: path.join(p.scratchRoot, OTHER, 'camp-tool-output'), want: OLD_FILES }],
    claude: [{ dir: path.join(home, '.claude'), want: LIVE }, { dir: path.join(home, '.claude', 'rules'), want: LIVE },
      { dir: home, covers: file.claude, kinds: ['text', 'link target'], want: LIVE, own: { text: jsonNote(file.claude), 'link target': fixedLink(f, file.claude) } }],
    codex: [{ dir: path.join(home, '.codex'), want: LIVE }, { dir: path.join(home, '.codex', 'prompts'), want: LIVE }],
    'theme-packs': [{ dir: path.join(userData, 'themes'), want: LIVE }, { dir: path.join(userData, 'themes', 'pokemon'), want: LIVE }],
    vault: [{ dir: p.vault, want: LIVE }, { dir: path.join(p.vault, 'Software Design'), want: LIVE }, { dir: path.join(p.vault, 'Daily Logs'), want: OLD_FILES }],
    palace: [{ dir: path.join(harnessHome, 'palace-stage'), want: LIVE, own: {} }, { dir: path.join(harnessHome, 'palace-stage', OTHER), want: OLD_FILES },
      { file: file.palace, rows: { wing: [row(file.palace, meta, (v) => [91, 'wing', v]), FOUND], document: [row(file.palace, meta, (v) => [92, 'chroma:document', v]), HISTORY] }, link: true }],
    databases: [
      { dir: harnessHome, covers: file.tunnels, want: LIVE, own: { text: jsonNote(file.tunnels), 'link target': fixedLink(f, file.tunnels) } },
      { file: file.harnessDb, rows: { row: [row(file.harnessDb, 'INSERT INTO command_history (agent_id, cwd, text, ts) VALUES (?, ?, ?, ?)', (v) => [OTHER, '/', v, 3]), FOUND] }, link: true },
      { file: file.hallways, rows: { row: [row(file.hallways, 'INSERT INTO hallways VALUES (?, ?, ?)', (v) => ['h9', v, '{}']), FOUND] }, link: true },
      { file: state, rows: { path: [row(state, 'INSERT INTO threads VALUES (?, ?)', (v) => ['t8', '/' + v + '/a']), FOUND], id: [row(state, 'INSERT INTO threads VALUES (?, ?)', (v) => [v, '/a']), HISTORY] }, link: true }
    ]
  };
};

const PLANT = {
  text: (dir, value, n) => { const at = path.join(dir, 'plant-' + n + '.json'); F.put(at, { note: value }); return at; },
  'file name': (dir, value) => { const at = path.join(dir, value + '.json'); F.put(at, '{}'); return at; },
  'folder name': (dir, value) => { const at = path.join(dir, value); F.put(path.join(at, 'x.txt'), 'x'); return at; },
  'link target': (dir, value, n) => { const at = path.join(dir, 'link-' + n); fs.mkdirSync(dir, { recursive: true }); fs.symlinkSync(path.join('/nowhere', value, 'x'), at); return at; }
};
const under = (dir, at) => { const rel = path.relative(dir, at); return !rel.startsWith('..') && !path.isAbsolute(rel); };

/** Plants every cell with a value of its own, links of fixed files last. The spec of each place says what must have a cell. */
function plantAll(f) {
  const table = spots(f);
  const specs = F.sweep.LIVE_PLACES.map((p) => {
    assert.ok(table[p.id], 'the place ' + p.id + ' has no row in this table');
    return [p.id, p.read(f.places)];
  });
  const cells = [];
  const last = [];
  const add = (place, where, kind, want, plant) => {
    const value = 'zz' + String(cells.length + last.length).padStart(3, '0') + 'old';
    const cell = { place, where: path.relative(f.root, where), kind, want, value };
    if (plant.fixed) last.push({ cell, plant }); else { cell.at = plant(value); cells.push(cell); }
  };
  for (const [id, spec] of specs) {
    const own = table[id];
    // The table follows the search: a root, a database or a repository that is new there needs a row here.
    for (const r of spec.roots) assert.ok(own.some((s) => (s.covers ? s.covers === r : s.dir && under(r, s.dir))) || path.dirname(r) === f.userData, id + ': no row for ' + r);
    for (const r of spec.repos ?? []) assert.ok(own.some((s) => under(r, s.dir)), id + ': no row for ' + r);
    for (const d of spec.databases ?? []) if (fs.existsSync(d.file) && under(d.file, own.find((s) => s.file === d.file)?.file ?? '/') === false) assert.match(d.file, /state_/, id + ': no row for ' + d.file);
    for (const s of [...own, ...(spec.skip ?? []).map((dir) => ({ dir, want: spec.named?.includes(dir) ? NEVER_OPENED_NAMED : NEVER_OPENED }))]) {
      if (s.rows) for (const [name, [plant, want]] of Object.entries(s.rows)) add(id, s.file, 'database ' + name, { count: want, detail: want }, plant);
      if (s.link) add(id, s.file, 'link target', { count: FOUND, detail: FOUND }, Object.assign(fixedLink(f, s.file), { fixed: true }));
      if (!s.dir) continue;
      for (const kind of s.kinds ?? KINDS) {
        const want = { count: s.count?.[kind] ?? s.want[kind], detail: s.detail?.[kind] ?? s.want[kind] };
        const given = s.own?.[kind];
        add(id, s.covers ?? s.dir, kind, want, given ? Object.assign(given, { fixed: kind === 'link target' }) : (value) => PLANT[kind](s.dir, value, cells.length));
      }
    }
  }
  for (const { cell, plant } of last) { cell.at = plant(cell.value); cells.push(cell); }
  for (const repo of [f.campRepo, f.project]) { F.git(repo, 'add', '-A'); F.git(repo, 'commit', '-qm', 'plants'); }
  return cells;
}

function ending(cell, r) {
  const here = (x) => x.path === cell.at || x.path.startsWith(cell.at + '#') || x.path.startsWith(cell.at + '/');
  if (r.missed.some((x) => here(x) && (!x.lines || x.lines.some((l) => l.value === cell.value)))) return FOUND;
  if (r.history.some(here)) return HISTORY;
  // Path by path: a row for several paths is named by the folder they share, which would stand in for everything below it.
  if (r.leftOut.some((x) => (x.as === 'gap' || x.why === F.sweep.NOT_READ) && under(x.path, cell.at))) return UNREAD;
  return r.uncounted?.includes(cell.place) ? UNCOUNTED : CLEAN;
}

/** Cells that share a path are searched apart, so that one never stands in for the other. */
function rounds(cells) {
  const out = [];
  for (const cell of cells) {
    let round = out.find((r) => !r.some((c) => c.at === cell.at));
    if (!round) out.push(round = []);
    round.push(cell);
  }
  return out;
}

test('a value planted in any place in any form is found, history or listed as not searched', async (t) => {
  const f = F.floor(t);
  const cells = plantAll(f);
  const wrong = [];
  const show = [];
  for (const round of rounds(cells)) {
    const values = round.map((c) => c.value);
    const count = F.sweep.sweepOldValues(f.places, { values });
    const detail = await F.sweep.searchOldValues(f.places, { values });
    for (const cell of round) {
      const got = { count: ending(cell, count), detail: ending(cell, detail) };
      show.push([cell.place, cell.where, cell.kind, got.count, got.detail].join(' | '));
      for (const mode of ['count', 'detail']) if (got[mode] === CLEAN || got[mode] !== cell.want[mode]) wrong.push([mode, cell.place, cell.where, cell.kind, 'is ' + got[mode], 'not ' + cell.want[mode]].join(' | '));
    }
  }
  if (process.env.OLD_VALUE_TABLE) fs.writeFileSync(process.env.OLD_VALUE_TABLE, show.join('\n') + '\n');
  assert.deepEqual(wrong, []);
});
