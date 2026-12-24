'use strict';

// Camp's window says why each idle worker is idle, from the same diagnosis the pool stall log uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');

const { poolIdleReport } = loadTs('src/main/poolIdleReasons.ts');
const { idleReasonText, IDLE_REASON_CODES } = loadTs('src/shared/poolIdle.ts');

const NOW = '2026-12-12T16:00:00Z';
const card = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', assignment: 'pool', kind: 'code', ...extra });
const worker = (id, extra = {}) => ({ id, dormant: true, restorable: true, live: false, idle: false, kinds: ['code'], projects: ['PokeCamp'], needs: [], ...extra });
const report = (cards, workers, extra = {}) => poolIdleReport(cards, { workers, ...(extra.state || {}) }, { skipped: {}, ...extra });
const UNTIL = Date.parse('2026-12-27T16:01:00Z');

test('a worker held at a usage limit names the provider and the reset time', () => {
  const r = report([card('a')], [worker('w', { quota: { code: 'quota', provider: 'codex', untilMs: UNTIL } })]);
  assert.deepEqual(r.workers.w, { code: 'quota', provider: 'codex', untilMs: UNTIL });
});

test('a launch refused for quota says the same as a held worker', () => {
  const r = report([card('a')], [worker('w')], { state: { canLaunch: () => false, launchRefusal: () => ({ code: 'quota', provider: 'codex', untilMs: UNTIL }) } });
  assert.deepEqual(r.workers.w, { code: 'quota', provider: 'codex', untilMs: UNTIL });
});

/** The named functions of mainPool.ts, compiled as they are, over a scope of stubs. */
function liftMainPool(names, scope) {
  const sf = ts.createSourceFile('mainPool.ts', fs.readFileSync('src/main/mainPool.ts', 'utf8'), ts.ScriptTarget.Latest, true);
  const found = {};
  (function walk(n) {
    if (ts.isFunctionDeclaration(n) && names.includes(n.name?.text)) found[n.name.text] = n.getText(sf);
    else if (ts.isVariableStatement(n) && names.includes(n.declarationList.declarations[0].name.getText(sf))) found[n.declarationList.declarations[0].name.getText(sf)] = n.getText(sf);
    else ts.forEachChild(n, walk);
  })(sf);
  const code = ts.transpileModule(names.map((n) => found[n]).join('\n').replace(/^export /gm, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('scope', `with (scope) {\n${code}\nreturn { ${names.join(', ')} };\n}`)(scope);
}

const quotaScope = (wait, signedOut = false) => ({
  limitWaits: { snapshot: () => (wait ? { w: wait } : {}) }, agySignedOut: () => signedOut,
  HARD_MODEL_WAIT: 'hard', CARD_ENGINE_WAIT: 'card', Date
});

test("mainPool's poolQuotaReason names what holds the worker", () => {
  const read = (wait, signedOut) => liftMainPool(['poolQuotaReason'], quotaScope(wait, signedOut)).poolQuotaReason('w');
  const later = Date.now() + 3_600_000;
  assert.deepEqual(read(undefined), { code: 'switching' });
  assert.deepEqual(read({ reason: 'hard' }), { code: 'hardWait' });
  assert.deepEqual(read({ reason: 'card' }), { code: 'cardWait' });
  assert.deepEqual(read({ provider: 'antigravity' }, true), { code: 'agySignedOut' });
  assert.deepEqual(read({ provider: 'unknown' }), { code: 'limit' });
  assert.deepEqual(read({ provider: 'codex', resetAtMs: later }), { code: 'quota', provider: 'codex', untilMs: later });
  assert.deepEqual(read({ provider: 'codex', resetAtMs: 1 }), { code: 'quota', provider: 'codex' });
});

test("mainPool's launchRefusal and spentReason give the reason a refused launch shows", () => {
  const now = Date.now();
  const resets = now + 3_600_000;
  const refusal = ({ signedOut = false, exhausted = {}, engine = 'codex', project = true, held = false, pacer = false } = {}) => {
    const scope = {
      root: '/hive', cfg: {}, now, exhaustion: exhausted, readings: {}, thresholds: {}, pacer: { hold: pacer },
      projectEntry: () => ({ ok: project }), jailRefusals: { held: () => held }, hive: { cloneRefusalHeld: () => false },
      creditsOnlyEntry: () => null, parseModelEntry: () => null, isAgentSdkAgent: () => false, restorable: new Map([['w', {}]]), liveViews: new Map(),
      agentWalk: () => ({ walk: [{ entry: { provider: engine, model: 'm' } }] }), currentStep: () => undefined, isLocalOnlyAgent: () => false,
      exclusionFor: () => () => undefined, pickAgentEntry: () => ({ entry: null }), candidateFor: () => ({}), agySignedOut: () => signedOut,
      isExhausted: (x, e) => !!x[e], engineFor: (provider) => provider
    };
    return liftMainPool(['spentReason', 'launchRefusal'], scope).launchRefusal({ id: 'w' }, card('a'));
  };
  assert.deepEqual(refusal({ exhausted: { codex: { untilMs: resets } } }), { code: 'quota', provider: 'codex', untilMs: resets });
  assert.deepEqual(refusal({ exhausted: { codex: { untilMs: now + 1000 } } }), { code: 'quota', provider: 'codex' });
  assert.deepEqual(refusal({ engine: 'agy', signedOut: true }), { code: 'agySignedOut' });
  assert.deepEqual(refusal({ engine: 'claude', pacer: true }), { code: 'pacer' });
  assert.deepEqual(refusal(), { code: 'noModel' });
  assert.deepEqual(refusal({ project: false }), { code: 'projectBroken', project: 'PokeCamp' });
  assert.deepEqual(refusal({ held: true }), { code: 'cardRefused' });
});

test('waiting cards that need a capability the worker lacks are counted', () => {
  const cards = ['a', 'b', 'c'].map((id) => card(id, { needs: ['unity'] }));
  assert.deepEqual(report(cards, [worker('w')]).workers.w, { code: 'needs', need: 'unity', count: 3 });
});

test('project, kind, hold, mail, own card, pinned, unpooled and empty-queue reasons', () => {
  assert.equal(report([card('a', { project: 'WWR' })], [worker('w')]).workers.w.code, 'projects');
  assert.equal(report([card('a', { kind: 'research' })], [worker('w')]).workers.w.code, 'kinds');
  assert.equal(report([card('a')], [worker('w', { onHold: true, holdWhy: 'paused' })]).workers.w.code, 'paused');
  assert.equal(report([card('a')], [worker('w', { wakingMail: true })]).workers.w.code, 'mail');
  assert.equal(report([card('a'), card('mine', { status: 'doing', assignee: 'w' })], [worker('w')]).workers.w.code, 'ownCard');
  assert.equal(report([card('a')], [], { skipped: { p: 'pinned' } }).workers.p.code, 'pinned');
  assert.equal(report([card('a')], [], { state: { notInPool: ['x'] } }).workers.x.code, 'notInPool');
  assert.equal(report([], [worker('w')]).workers.w.code, 'noCards');
  assert.equal(report([card('a', { dependsOn: ['open'] }), card('open', { assignment: undefined, assignee: 'z' })], [worker('w')]).workers.w.code, 'noReady');
});

test('a worker with two reasons shows the one that lasts longest to clear: quota over project mismatch', () => {
  const r = report([card('a', { project: 'WWR' })], [worker('w', { quota: { code: 'quota', provider: 'claude' } })]);
  assert.deepEqual(r.workers.w, { code: 'quota', provider: 'claude' });
});

test('a reason clears once it stops being true', () => {
  assert.equal(report([card('a')], [worker('w', { onHold: true, holdWhy: 'halted' })]).workers.w.code, 'halted');
  assert.equal(report([card('a')], [worker('w')], { claimed: 'w' }).workers.w, undefined);
  assert.notEqual(report([card('a')], [worker('w')]).workers.w.code, 'halted');
});

test('unknown: a card fits and nothing blocks the worker, so no reason is guessed', () => {
  assert.equal(report([card('a')], [worker('w')]).workers.w.code, 'unknown');
});

test('no card fits this worker when the only cards need two things apart', () => {
  const cards = [card('a', { kind: 'research' }), card('b', { project: 'WWR' })];
  assert.equal(report(cards, [worker('w')]).workers.w.code, 'noFit');
});

// mainPool sets startInFlight for every live session that is not pool-idle.
const atWork = { dormant: false, live: true, idle: false, startInFlight: true };

test('a live worker that is not pool-idle is not free, never "Starting", and does not hide the headline', () => {
  const r = report([card('a')], [worker('busy', atWork), worker('w', { onHold: true, holdWhy: 'paused' })]);
  assert.equal(r.workers.busy.code, 'notFree');
  assert.ok(r.headline);
});

test('blocked, held, waiting and merge-only cards are not counted as waiting', () => {
  const extras = [
    card('b', { needs: ['unity'], dependsOn: ['open'] }), card('h', { needs: ['unity'], heldAnswer: { at: NOW } }),
    card('ww', { needs: ['unity'], workerWait: { kind: 'restart' } }), card('open', { assignment: undefined, assignee: 'z' })
  ];
  const r = report([card('a', { needs: ['unity'] }), ...extras], [worker('w')]);
  assert.deepEqual(r.workers.w, { code: 'needs', need: 'unity', count: 1 });
  assert.equal(r.headline.count, 1);
  assert.equal(report(extras, [worker('w')]).workers.w.code, 'noReady');
  const merge = report([card('a')], [worker('w')], { state: { mergeOnly: true } });
  assert.equal(merge.workers.w.code, 'noReady');
  assert.equal(merge.headline, undefined);
});

test('a refusal is never taken from a card that is not waiting', () => {
  const cards = [card('blocked', { dependsOn: ['open'] }), card('a'), card('open', { assignment: undefined, assignee: 'z' })];
  const asked = [];
  report(cards, [worker('w')], { state: { canLaunch: () => false, launchRefusal: (_w, c) => { asked.push(c.id); return { code: 'cardRefused' }; } } });
  assert.deepEqual(asked, ['a']);
});

test('the headline stays with the worker that fits, even when it is busy', () => {
  const other = [worker('p1', { projects: ['WWR'] }), worker('p2', { projects: ['WWR'] })];
  const own = card('mine', { status: 'doing', assignee: 'able' });
  assert.deepEqual(report([card('a'), own], [...other, worker('able')]).headline, { count: 1, reason: { code: 'ownCard' }, who: ['able'] });
  assert.deepEqual(report([card('a')], [...other, worker('able', atWork)]).headline, { count: 1, reason: { code: 'notFree' }, who: ['able'] });
});

test('the headline names the most common cause while cards wait and none is claimed', () => {
  const cards = [card('a'), card('b')];
  const workers = [worker('x', { quota: { code: 'quota', provider: 'codex', untilMs: UNTIL } }), worker('y', { quota: { code: 'quota', provider: 'codex', untilMs: UNTIL } }), worker('z', { onHold: true, holdWhy: 'paused' })];
  assert.deepEqual(report(cards, workers).headline, { count: 2, reason: { code: 'quota', provider: 'codex', untilMs: UNTIL }, who: ['x', 'y'] });
});

test('the headline prefers a worker that could take a waiting card', () => {
  const workers = [worker('p1', { projects: ['WWR'] }), worker('p2', { projects: ['WWR'] }), worker('able', { onHold: true, holdWhy: 'paused' })];
  assert.deepEqual(report([card('a')], workers).headline, { count: 1, reason: { code: 'paused' }, who: ['able'] });
});

test('cards no pool worker can take make the stall cause the headline', () => {
  const h = report([card('a', { needs: ['chrome'] })], [worker('w')]).headline;
  assert.equal(h.count, 1);
  assert.equal(h.reason.code, 'cause');
  assert.match(h.reason.text, /needing chrome, which no pool worker has/);
});

test('no headline when a card is claimed or starting, or nothing waits', () => {
  assert.equal(report([card('a')], [worker('w')], { claimed: 'w' }).headline, undefined);
  assert.equal(report([card('a')], [worker('s', { startInFlight: true, startPending: true }), worker('w', { onHold: true, holdWhy: 'paused' })]).headline, undefined);
  assert.equal(report([], [worker('w')]).headline, undefined);
});

test('every reason code has a short line in every locale', () => {
  for (const lang of ['en', 'ar', 'zh-CN']) {
    const strings = require(`../src/renderer/src/i18n/locales/${lang}.json`).poolIdle;
    const t = (key, vars = {}) => {
      const [, ...path] = key.split('.');
      const raw = path.reduce((o, k) => o?.[k], strings) ?? strings?.[`${path[0]}_other`];
      assert.ok(raw, `${lang} is missing ${key}`);
      return raw.replace(/{{(\w+)}}/g, (_, k) => vars[k]);
    };
    for (const code of IDLE_REASON_CODES) {
      const line = idleReasonText({ code, provider: 'codex', untilMs: UNTIL, count: 3, need: 'unity', project: 'PokeCamp', text: 'x' }, t, lang);
      assert.ok(line.length > 0 && line.length <= 56, `${lang} ${code} is too long for two tile lines: ${line}`);
    }
  }
});
