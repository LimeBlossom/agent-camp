'use strict';

// The WWR Reference regen (src/main/wwrReferenceRegen.ts): a merge into GT's master, or Camp start, archives the tip,
// runs Core.Reference on it, commits only the report's paths in the vault and pushes. A fake runner stands in for git,
// bash and dotnet; every call it sees is recorded.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { until } = require('../test-support/wait.cjs');
const { WwrReferenceRegen, WWR_REFERENCE_LOG_KIND, findingLines } = loadTs('src/main/wwrReferenceRegen.ts');
const { soleVault } = loadTs('src/main/workspacePaths.ts');

const GT = '/gt';
const VAULT = '/vault';
const TIP = 'a'.repeat(40);
const TIP2 = 'b'.repeat(40);
const COMMIT = 'c'.repeat(40);

const emptyReport = (tip) => ({ gtCommit: tip, dryRun: false, changedPages: [], renamed: [], removed: [], deadLinks: [] });
const renameReport = (tip) => ({
  ...emptyReport(tip),
  changedPages: ['Game Design/WWR Reference/Units/Popsaw (unit).md', 'Game Design/WWR Reference/Units/Pleatback (unit).md', 'Game Design/WWR Reference/manifest.json'],
  renamed: [{ kind: 'unit', key: 'unit:27', from: 'Pleatback', to: 'Popsaw', rewritten: ['Game Design/Opening Cinematic.md'], skipped: ['Game Design/Busy Note.md'] }]
});

function setup(o = {}) {
  const calls = [], logs = [], cards = [], mails = [];
  let state = o.state ?? {};
  let tip = o.tip ?? TIP;
  let report = o.report ?? ((t) => renameReport(t));
  const responses = o.responses ?? {};
  const gate = o.gate; // a promise the dotnet call waits on
  const scratches = [], removed = [];
  const run = async (file, args, opts) => {
    calls.push({ file, args, opts });
    const key = file === 'git' ? 'git ' + args.filter((a) => a !== '-C' && a !== GT && a !== VAULT && a !== '--literal-pathspecs')[0] : file;
    if (responses[key]) { const r = responses[key](args, calls); if (r) return r; }
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (file === 'bash') return ok();
    if (file === '/usr/bin/dotnet' && args[0] === 'build') return ok();
    if (file === '/usr/bin/dotnet') { if (gate) await gate(); return ok(JSON.stringify(report(args[args.indexOf('--gt-commit') + 1]))); }
    const sub = key.slice(4);
    if (args[1] === GT) {
      if (sub === 'rev-parse') return ok(tip + '\n');
      if (sub === 'cat-file') return ok();
    }
    switch (sub) {
      case 'add': case 'commit': case 'reset': case 'fetch': case 'update-ref': return ok();
      case 'diff': return { code: 1, stdout: '', stderr: '' };
      case 'rev-parse': return ok((args.includes('HEAD') ? COMMIT : 'f'.repeat(40)) + '\n');
      case 'symbolic-ref': return ok('main\n');
      case 'config': return ok(args.at(-1).endsWith('.remote') ? 'origin\n' : 'refs/heads/main\n');
      case 'push': return ok();
      default: throw new Error('unexpected call ' + file + ' ' + args.join(' '));
    }
  };
  const r = new WwrReferenceRegen({
    gt: () => ({ repo: o.gtRepo ?? GT, branch: 'master' }),
    vault: () => o.vault ?? { ok: true, path: VAULT },
    dotnet: () => '/usr/bin/dotnet',
    run,
    makeScratch: () => { const d = '/scratch/wwr-reference-' + scratches.length; scratches.push(d); return d; },
    removeScratch: (d) => removed.push(d),
    loadState: () => state,
    saveState: (s) => { state = JSON.parse(JSON.stringify(s)); },
    log: (row) => logs.push(row),
    cards: () => cards,
    addCard: (c) => { if (cards.some((x) => x.id === c.id)) return false; cards.push(c); return true; },
    mailBoss: (subject, body) => mails.push({ subject, body }),
    now: () => Date.parse('2026-12-21T12:00:00Z')
  });
  const vaultCalls = () => calls.filter((c) => c.file === 'git' && c.args[1] === VAULT).map((c) => c.args.slice(2));
  return { r, calls, logs, cards, mails, scratches, removed, vaultCalls, state: () => state, setTip: (t) => { tip = t; }, setReport: (f) => { report = f; } };
}

const merge = (over = {}) => ({ repo: GT, branch: 'card-1', target: 'master', head: TIP, ...over });

test('a merge into GT master archives the tip, runs the contract command there, and commits only the report paths by pathspec', async () => {
  const s = setup();
  await s.r.onMerged(merge());
  const archive = s.calls.find((c) => c.file === 'bash');
  assert.deepEqual(archive.args.slice(6), [GT, TIP, '/scratch/wwr-reference-0', 'Core', 'Core.Reference', 'Assets/StreamingAssets/FeltGoblins/unity.json']);
  assert.match(archive.args[4], /git -C "\$1" archive "\$2"/);
  const dotnetCalls = s.calls.filter((c) => c.file === '/usr/bin/dotnet');
  assert.deepEqual(dotnetCalls[0].args, ['build', 'Core.Reference/Core.Reference.csproj', '-c', 'Release', '-v', 'q', '--nologo'], 'built first, so compiler output never lands on the report stdout');
  const tool = dotnetCalls[1];
  assert.equal(tool.opts.cwd, '/scratch/wwr-reference-0');
  assert.deepEqual(tool.args, ['run', '--no-build', '--project', 'Core.Reference/Core.Reference.csproj', '-c', 'Release', '--', '--vault', VAULT, '--gt-commit', TIP, '--gt-root', '/scratch/wwr-reference-0']);
  const paths = ['Game Design/Opening Cinematic.md', 'Game Design/WWR Reference/Units/Pleatback (unit).md', 'Game Design/WWR Reference/Units/Popsaw (unit).md', 'Game Design/WWR Reference/manifest.json'];
  const v = s.vaultCalls();
  assert.deepEqual(v.find((a) => a.includes('add')), ['--literal-pathspecs', 'add', '--', ...paths]);
  const commit = v.find((a) => a.includes('commit'));
  assert.deepEqual(commit.slice(commit.indexOf('--')), ['--', ...paths], 'the commit names its paths, so other staged work stays out');
  assert.ok(!v.some((a) => a.includes('-A') || a.includes('--all') || a.includes('.')), 'never a blanket add');
  assert.deepEqual(v.find((a) => a[0] === 'push'), ['push', '-q', 'origin', COMMIT + ':refs/heads/main']);
  assert.deepEqual(s.state(), { lastTip: TIP });
  assert.deepEqual(s.removed, ['/scratch/wwr-reference-0'], 'the scratch extract is removed');
  const row = s.logs.find((l) => l.kind === WWR_REFERENCE_LOG_KIND);
  assert.equal(row.ok, true);
  assert.equal(row.tip, TIP);
  assert.equal(row.commit, COMMIT);
  assert.equal(row.changedPages, 3);
  assert.equal(row.rewritten, 1);
  assert.equal(row.skippedFiles, 1);
  assert.ok(!s.calls.some((c) => c.args.includes('checkout') || c.opts.cwd === GT && c.file !== 'git'), 'the GT checkout is only read through git');
});

test('a merge into another repo or branch, or a tip already generated, runs nothing', async () => {
  const s = setup({ state: { lastTip: TIP } });
  await s.r.onMerged(merge({ repo: '/camp' }));
  await s.r.onMerged(merge({ target: 'feature' }));
  assert.equal(s.calls.length, 0);
  await s.r.request();
  assert.deepEqual(s.calls.map((c) => c.args[2]), ['rev-parse', 'rev-parse'], 'only the tip is read (before and after the run)');
  assert.deepEqual(s.logs, []);
});

test('a run that changed nothing commits nothing and stores the tip', async () => {
  const s = setup({ report: emptyReport });
  await s.r.request();
  assert.deepEqual(s.vaultCalls(), []);
  assert.deepEqual(s.state(), { lastTip: TIP });
  assert.deepEqual(s.cards, []);
  assert.equal(s.logs[0].ok, true);
});

test('removals, dead links and skipped files open one Vault pool card, and an open card that carries them stops a duplicate', async () => {
  const report = (t) => ({
    ...renameReport(t),
    removed: [{ kind: 'unit', key: 'unit:31', name: 'Grub', links: [{ file: 'Frost Junk Beasts.md', line: 12 }] }],
    deadLinks: [{ file: 'Steamworks Felt Roster.md', line: 4, target: 'Foo (unit)' }]
  });
  const s = setup({ report });
  await s.r.request();
  assert.equal(s.cards.length, 1);
  const c = s.cards[0];
  assert.equal(c.project, 'Vault');
  assert.equal(c.assignment, 'pool');
  assert.equal(c.status, 'todo');
  assert.match(c.description, /^1\. unit Grub \(unit:31\) was removed; Frost Junk Beasts\.md:12 still links it$/m);
  assert.match(c.description, /^2\. \[\[Foo \(unit\)\]\] at Steamworks Felt Roster\.md:4 resolves to no page$/m);
  assert.match(c.description, /^3\. Game Design\/Busy Note\.md still links \[\[Pleatback \(unit\)\]\]/m);
  assert.equal(s.logs[0].card, c.id);
  // The next tip reports the same findings plus one new: only the new one gets a card.
  s.setTip(TIP2);
  s.setReport((t) => ({ ...report(t), deadLinks: [...report(t).deadLinks, { file: 'Opening Cinematic.md', line: 9, target: 'Bar (gear)' }] }));
  await s.r.request();
  assert.equal(s.cards.length, 2);
  assert.match(s.cards[1].description, /^1\. \[\[Bar \(gear\)\]\] at Opening Cinematic\.md:9/m);
  assert.doesNotMatch(s.cards[1].description, /Grub|Foo/);
  // Nothing new, while both are open: no card.
  s.setTip('d'.repeat(40));
  await s.r.request();
  assert.equal(s.cards.length, 2);
  assert.equal(s.logs.at(-1).cardCarried, 4);
  // A done card no longer carries its findings.
  s.cards[0].status = 'done';
  s.setTip('e'.repeat(40));
  await s.r.request();
  assert.equal(s.cards.length, 3);
});

test('a failed run opens one failure card, keeps the last tip, never throws, and an open failure card stops a duplicate', async () => {
  const s = setup({ responses: { '/usr/bin/dotnet': () => ({ code: 1, stdout: '', stderr: 'error CS0246: GearCatalog not found' }) } });
  await assert.doesNotReject(s.r.onMerged(merge()));
  assert.deepEqual(s.state(), {});
  assert.deepEqual(s.vaultCalls(), [], 'nothing is committed');
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].title, 'WWR Reference regen failed at tool');
  assert.match(s.cards[0].description, /error CS0246/);
  assert.deepEqual(s.removed, ['/scratch/wwr-reference-0']);
  const row = s.logs[0];
  assert.deepEqual([row.kind, row.ok, row.stage, row.tip], [WWR_REFERENCE_LOG_KIND, false, 'tool', TIP]);
  s.setTip(TIP2);
  await s.r.request();
  assert.equal(s.cards.length, 1, 'the open failure card already carries this failure');
  assert.equal(s.logs.at(-1).cardCarried, 1);
});

test('a report that is not the contract, or names a path outside the vault, fails without committing', async () => {
  for (const bad of [(t) => 'not json', (t) => ({ ...emptyReport('0'.repeat(40)) }), (t) => ({ ...emptyReport(t), changedPages: ['../escape.md'] }), (t) => ({ ...emptyReport(t), changedPages: ['/abs.md'] })]) {
    const s = setup({ report: bad, responses: { '/usr/bin/dotnet': (args) => { const out = bad(args[args.indexOf('--gt-commit') + 1]); return { code: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' }; } } });
    await s.r.request();
    assert.deepEqual(s.vaultCalls(), []);
    assert.equal(s.logs[0].stage, 'report');
    assert.deepEqual(s.state(), {});
  }
});

test('a GT tip without the tool yet is skipped quietly: no card, no stored tip', async () => {
  const s = setup({ responses: { 'git cat-file': () => ({ code: 128, stdout: '', stderr: 'fatal: path not in tip' }) } });
  await s.r.request();
  assert.deepEqual(s.cards, []);
  assert.deepEqual(s.state(), {});
  assert.equal(s.logs[0].skipped, 'no-tool');
  assert.ok(!s.calls.some((c) => c.file === 'bash'));
});

test('a rejected push rebases onto the fetched upstream when FETCH_HEAD reads empty', async () => {
  let pushes = 0;
  const UP = '9'.repeat(40), REB = '8'.repeat(40), PARENT = '7'.repeat(40);
  const s = setup({
    responses: {
      'git push': () => (++pushes === 1 ? { code: 1, stdout: '', stderr: ' ! [rejected] main -> main (fetch first)' } : null),
      'git rev-parse': (args) => (args.includes('FETCH_HEAD') ? { code: 0, stdout: '', stderr: '' } : args.at(-1).startsWith('refs/camp-merge/') ? { code: 0, stdout: UP, stderr: '' } : args.at(-1) === COMMIT + '^' ? { code: 0, stdout: PARENT, stderr: '' } : null),
      'git merge-base': () => ({ code: 0, stdout: '', stderr: '' }),
      'git merge-tree': () => ({ code: 0, stdout: 'tree123\n', stderr: '' }),
      'git log': () => ({ code: 0, stdout: 'vault: regenerate\n', stderr: '' }),
      'git commit-tree': () => ({ code: 0, stdout: REB + '\n', stderr: '' })
    }
  });
  await s.r.request();
  const v = s.vaultCalls();
  assert.deepEqual(v.find((a) => a[0] === 'merge-tree'), ['merge-tree', '--write-tree', '--merge-base', PARENT, UP, COMMIT]);
  assert.deepEqual(v.find((a) => a[0] === 'commit-tree'), ['commit-tree', 'tree123', '-p', UP, '-m', 'vault: regenerate']);
  assert.deepEqual(v.filter((a) => a[0] === 'push').at(-1), ['push', '-q', 'origin', REB + ':refs/heads/main']);
  assert.deepEqual(v.at(-1), ['reset', '-q', '--keep', REB]);
  assert.ok(!v.some((a) => a[0] === 'rebase' || a[0] === 'stash' || a[0] === 'checkout'));
  assert.equal(pushes, 2);
  assert.deepEqual(s.state(), { lastTip: TIP });
  assert.equal(s.logs[0].commit, REB);
});

test('a push rejected twice opens the failure card and keeps the last tip', async () => {
  const s = setup({
    responses: {
      'git push': () => ({ code: 1, stdout: '', stderr: ' ! [rejected]' }),
      'git merge-base': () => ({ code: 0, stdout: '', stderr: '' }),
      'git merge-tree': () => ({ code: 0, stdout: 'tree123\n', stderr: '' }),
      'git log': () => ({ code: 0, stdout: 'msg', stderr: '' }),
      'git commit-tree': () => ({ code: 0, stdout: '8'.repeat(40), stderr: '' })
    }
  });
  await s.r.request();
  assert.equal(s.logs[0].stage, 'push');
  assert.equal(s.cards[0].title, 'WWR Reference regen failed at push');
  assert.deepEqual(s.state(), {});
  assert.ok(!s.vaultCalls().some((a) => a[0] === 'reset'));
});

test('a rejected push with unpushed commits of others under the regen commit is not rebased', async () => {
  const s = setup({ responses: { 'git push': () => ({ code: 1, stdout: '', stderr: 'rejected' }), 'git merge-base': () => ({ code: 1, stdout: '', stderr: '' }) } });
  await s.r.request();
  assert.match(s.logs[0].error, /unpushed commits lie under/);
  assert.ok(!s.vaultCalls().some((a) => a[0] === 'merge-tree' || a[0] === 'commit-tree'));
});

test('one run at a time: any number of merges during a run queue exactly one more', async () => {
  let release, entered = 0;
  const gate = () => { entered++; return new Promise((r) => { release = r; }); };
  const s = setup({ gate });
  const first = s.r.onMerged(merge());
  await until(() => entered === 1);
  s.setTip(TIP2);
  s.r.onMerged(merge({ head: TIP2 }));
  s.r.onMerged(merge({ head: TIP2 }));
  s.r.request();
  assert.equal(entered, 1, 'no second tool run starts beside the first');
  release();
  await until(() => entered === 2);
  release();
  await first;
  assert.equal(entered, 2);
  assert.deepEqual(s.logs.map((l) => l.tip), [TIP, TIP2]);
  assert.deepEqual(s.state(), { lastTip: TIP2 });
});

test('a tip that moves during a run without a merge gets one more run', async () => {
  let release, entered = 0;
  const s = setup({ gate: () => { entered++; return new Promise((r) => { release = r; }); } });
  const done = s.r.request();
  await until(() => entered === 1);
  s.setTip(TIP2);
  release();
  await until(() => entered === 2);
  release();
  await done;
  assert.deepEqual(s.state(), { lastTip: TIP2 });
});

test('no single vault, or no GT project, degrades: a card for the first, nothing for the second', async () => {
  const s = setup({ vault: { ok: false, error: 'no repo in config registeredRepos holds a .obsidian folder' } });
  await s.r.request();
  assert.equal(s.logs[0].stage, 'config');
  assert.equal(s.cards.length, 1);
  const none = setup({ gtRepo: '' });
  await none.r.onMerged(merge({ repo: '' }));
  await none.r.request();
  assert.deepEqual(none.calls, []);
});

test('a card the ledger refuses is mailed to the Boss', async () => {
  const s = setup({ responses: { 'bash': () => ({ code: 128, stdout: '', stderr: 'fatal: not a tree' }) } });
  s.cards.push({ id: 'wwr-reference-failed-' + TIP.slice(0, 9), status: 'done', description: '' });
  const orig = s.r.d.addCard;
  s.r.d.addCard = () => false;
  await s.r.request();
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].subject, /failed at archive/);
  s.r.d.addCard = orig;
});

test('Camp wires the regen into the merge listener and runs it once at start', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8');
  assert.ok(/hive\.setMergeListener\(\(m\) => \{[^}]*wwrReferenceRegen\.onMerged\(m\)/.test(src), 'merge listener calls the regen');
  const boot = src.slice(src.indexOf('export function bootstrapHiveServices'));
  assert.ok(boot.slice(0, boot.indexOf('\nexport function', 1)).includes('void wwrReferenceRegen.request()'), 'start path runs the regen once');
});

test('the vault is the one registered repo with a .obsidian folder', () => {
  const has = (p) => p === '/v/.obsidian' || p === '/w/.obsidian';
  assert.deepEqual(soleVault(['/scratch', '/v'], has), { ok: true, path: '/v' });
  assert.equal(soleVault(['/scratch'], has).ok, false);
  assert.equal(soleVault(['/v', '/w'], has).ok, false);
});

test('finding lines are stable keys for duplicate checks', () => {
  const r = { ...renameReport(TIP), removed: [{ kind: 'gear', key: 'gear:x', name: 'X', links: [] }] };
  assert.deepEqual(findingLines(r), findingLines(JSON.parse(JSON.stringify(r))));
  assert.match(findingLines(r)[0], /no note links it/);
});
