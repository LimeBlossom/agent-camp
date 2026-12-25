'use strict';
/**
 * Card camp-crash-leaves-old-sessions: every agent session is bound (BindsTo) to a lifeline scope that ends with the
 * process owning its PTY, so systemd ends the session however that process died. The first tests inject systemd; the
 * live ones need a user bus and say so when there is none (an agent's jail has none, the merge gate has).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { rig, alive } = require('../test-support/session-rig.cjs');
const { until } = require('../test-support/wait.cjs');

function rigged(t, startLifeline) {
  const { AgentSessions } = loadTs('src/main/agentSession.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-lifeline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [];
  const sessions = new AgentSessions({
    hiveRoot: dir, ledgerFile: path.join(dir, 'sessions.json'), log: (r) => rows.push(r),
    owner: { pid: 900, start: 9000, startedAt: 1_000_000 }, procs: () => [], kill: () => {},
    systemd: { startLifeline }
  });
  return { rows, go: (agentId = 'god') => sessions.prepare({ agentId, file: '/usr/bin/claude', args: ['--x', 'two\nlines'], env: {} }) };
}
const prop = (p, name) => p.args.filter((a) => a.startsWith(`--property=${name}=`)).map((a) => a.slice(`--property=${name}=`.length));
const unitOf = (p) => p.args.find((a) => a.startsWith('--unit='))?.slice('--unit='.length);

test('session argv carries BindsTo and After of an active lifeline', (t) => {
  const units = [];
  const f = rigged(t, (unit) => { units.push(unit); return { alive: () => true }; });
  const [a, b] = [f.go('god'), f.go('tepig')];
  assert.equal(units.length, 1);
  assert.match(units[0], /^camp-life-900-9000/);
  for (const p of [a, b]) {
    assert.equal(p.file, 'systemd-run');
    assert.deepEqual(prop(p, 'BindsTo'), [units[0] + '.scope']);
    assert.deepEqual(prop(p, 'After'), [units[0] + '.scope']);
    assert.equal(prop(p, 'TimeoutStopSec').length, 1, 'a session that ignores TERM is killed soon after');
    assert.ok(p.args.includes('--slice=agents.slice'));
    const tail = p.args.slice(p.args.indexOf('--') + 1);
    assert.deepEqual(tail.slice(-3), ['/usr/bin/claude', '--x', 'two\nlines'], 'the argv is intact');
  }
  assert.match(unitOf(a), /^camp-agent-god-/);
  assert.notEqual(unitOf(a), unitOf(b));
  assert.notEqual(unitOf(a), unitOf(f.go('god')), 'a respawn never collides with the unit still stopping');
});

test('injected failure: session starts unbound (no BindsTo), one session-lifeline-failed row, the next spawn tries again', (t) => {
  let up = false; let tries = 0;
  const f = rigged(t, () => { tries++; return up ? { alive: () => true } : null; });
  const p = f.go();
  assert.equal(p.ok, true);
  assert.equal(p.file, 'systemd-run', 'it still gets its capped scope');
  assert.deepEqual(prop(p, 'BindsTo'), []);
  assert.equal(unitOf(p), undefined, 'camp-agent-* names only bound sessions');
  assert.equal(f.rows.filter((r) => r.kind === 'session-lifeline-failed').length, 1);
  up = true;
  assert.equal(prop(f.go(), 'BindsTo').length, 1);
  assert.equal(tries, 2);
});

test('a minimal env (SDK wake) gets the bus address for systemd-run only: the session itself starts without it', (t) => {
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = '/run/user/1';
  t.after(() => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; });
  const p = rigged(t, () => ({ alive: () => true })).go();
  assert.equal(p.env.XDG_RUNTIME_DIR, '/run/user/1');
  const command = p.args.slice(p.args.indexOf('--') + 1);
  assert.equal(command[0], 'env');
  assert.equal(command[command.indexOf('XDG_RUNTIME_DIR') - 1], '-u');
});

test('the lifeline died while its owner lives: next spawn gets a new lifeline name, row logged', (t) => {
  const units = []; let first = true;
  const f = rigged(t, (unit) => { units.push(unit); const mine = units.length; return { alive: () => mine !== 1 || first }; });
  f.go();
  first = false;
  const p = f.go();
  assert.equal(new Set(units).size, 2);
  assert.deepEqual(prop(p, 'BindsTo'), [units[1] + '.scope']);
  assert.equal(f.rows.filter((r) => r.kind === 'session-lifeline-lost').length, 1);
});

test('Unity, camp-job, gate, crash guard: argv of each has no BindsTo', () => {
  const s = loadTs('src/main/agentScope.ts');
  for (const argv of [s.agentScopePrefix(), s.gateScopePrefix(200), s.jobScopePrefix('camp-job-a-1'), s.unityScopePrefix('camp-unity-1', false)]) {
    assert.ok(!argv.some((a) => a.includes('BindsTo')), argv.join(' '));
  }
  const { crashGuardArgv } = loadTs('src/main/campCrashGuard.ts');
  assert.ok(!crashGuardArgv('/repo/camp-restart', 4242, 37).some((a) => a.includes('BindsTo')));
});

/** The real lifeline over a systemd-run that only runs its command: checks the pipe, not what systemd does with it. */
async function overFakeSystemd(t, body) {
  const r = rig(t);
  const bin = path.join(r.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'systemd-run'), `#!/bin/bash\ncase "$*" in *--unit=camp-life-*) ${body};; esac\nwhile [ "\${1#-}" != "$1" ]; do if [ "$1" = -- ]; then shift; break; fi; shift; done; exec "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  t.after(() => { process.env.PATH = before; });
  const o = await r.owner([{ agentId: 'oshawott' }], { realSystemd: true, bystander: true });
  await o.session(0);
  return { r, o };
}
const linux = { skip: process.platform !== 'linux' && 'linux only' };

test('the lifeline process ends with its owner, also while a second child and the session live on', linux, async (t) => {
  const { r, o } = await overFakeSystemd(t, 'echo $$ > "$(dirname "$0")/life"');
  const life = Number(fs.readFileSync(path.join(r.dir, 'bin', 'life'), 'utf8'));
  assert.ok(o.results[0].args.some((a) => a.startsWith('--property=BindsTo=camp-life-')));
  assert.ok(alive(life), 'it runs as long as the owner does');
  o.child.kill('SIGKILL');
  await until(() => !alive(life));
  assert.ok(alive(o.results[0].bystander) && alive(o.results[0].pid));
});

test('systemd-run fails for the real lifeline: the session starts unbound', linux, async (t) => {
  const { r, o } = await overFakeSystemd(t, 'exit 1');
  assert.ok(!o.results[0].args.some((a) => a.includes('BindsTo')));
  assert.equal(r.rows().filter((x) => x.kind === 'session-lifeline-failed').length, 1);
});

const bus = process.platform === 'linux' && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore' }).status === 0;
const live = { skip: !bus && 'no systemd user bus here: the live lifeline is NOT checked by this run' };

/** Ends the owner with a signal and waits for its session, trapping TERM and HUP, to be gone. No sweep runs here. */
async function endOwner(t, signal, over) {
  const r = rig(t);
  const o = await r.owner([{ agentId: 'oshawott' }, { agentId: 'free', unbound: true }], { realSystemd: true, ...over });
  const [bound, free] = [await o.session(0), await o.session(1)];
  assert.ok(alive(bound.pid) && alive(bound.child));
  o.child.kill(signal);
  await until(() => !alive(bound.pid) && !alive(bound.child));
  return { o, bound, free };
}

test('ISOLATED: SIGKILL the owner, no new owner and no sweep run; TERM+HUP-trapping fake and its setsid child gone. Control: same fake unbound stays alive', live, async (t) => {
  const { free } = await endOwner(t, 'SIGKILL');
  assert.ok(alive(free.pid) && alive(free.child));
});

test('SIGBUS, the signal of 12-23, ends them the same way', live, async (t) => {
  const { free } = await endOwner(t, 'SIGBUS');
  assert.ok(alive(free.pid) && alive(free.child));
});

test('a second child of the owner is alive when the owner is SIGKILLed: lifeline still ends', live, async (t) => {
  const { o } = await endOwner(t, 'SIGKILL', { bystander: true });
  assert.ok(alive(o.results[0].bystander), 'it is still running, so it held no write end of the lifeline pipe');
});

test('session trapping TERM and HUP is KILLed after TimeoutStopSec', live, async (t) => {
  const { bound } = await endOwner(t, 'SIGTERM'); // the owner dies of TERM; the session ignores the TERM systemd sends it
  assert.equal(alive(bound.pid), false);
});

test('quit: setsid child gone', live, async (t) => {
  const r = rig(t);
  const o = await r.owner([{ agentId: 'oshawott' }], { realSystemd: true });
  const s = await o.session(0);
  o.child.stdin.end();
  await until(() => !alive(s.pid) && !alive(s.child));
});
