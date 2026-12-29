'use strict';

// Card 4406 (send-back 3): no worker gets the libvirt socket; Camp's broker serves a fixed set of
// operations on the win11 domain and refuses everything else.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { LibvirtBroker, LIBVIRT_DOMAIN } = loadTs('src/main/libvirtBroker.ts');
const { jailPlan, jailArgv } = loadTs('src/main/agentJail.ts');
const root = path.join(__dirname, '..');

const b64 = (s) => Buffer.from(s).toString('base64');

function setup(t, { allowed = true, handler } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-libvirt-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = path.join(home, 'hive');
  const dir = path.join(hive, 'agents', 'a1');
  fs.mkdirSync(path.join(dir, 'libvirt-requests'), { recursive: true });
  const calls = [];
  const logs = [];
  const broker = new LibvirtBroker({
    hiveRoot: () => hive,
    allowed: (id) => id === 'a1' && allowed,
    run: async (argv) => { calls.push(argv); return handler ? handler(argv) : { code: 0, stdout: 'ok\n', stderr: '' }; },
    log: (e) => logs.push(e)
  });
  const submit = async (id, req) => {
    fs.writeFileSync(path.join(dir, 'libvirt-requests', id + '.json'), JSON.stringify(req));
    await broker.tick();
    const rf = path.join(dir, 'libvirt-results', id + '.json');
    return fs.existsSync(rf) ? JSON.parse(fs.readFileSync(rf, 'utf8')) : null;
  };
  return { dir, calls, logs, submit, broker };
}

const BASE = ['-c', 'qemu:///system'];

test('libvirt broker: start, shutdown and destroy are forwarded on win11 only', async (t) => {
  const s = setup(t);
  assert.equal(LIBVIRT_DOMAIN, 'win11');
  for (const op of ['start', 'shutdown', 'destroy']) {
    const r = await s.submit('j-' + op, { op });
    assert.equal(r.ok, true, op);
  }
  assert.deepEqual(s.calls, [[...BASE, 'start', 'win11'], [...BASE, 'shutdown', 'win11'], [...BASE, 'destroy', 'win11']]);
});

test('libvirt broker: setmem is forwarded in KiB, max uses setmaxmem; bad sizes refused', async (t) => {
  const s = setup(t);
  assert.equal((await s.submit('m1', { op: 'setmem', mib: 16384 })).ok, true);
  assert.equal((await s.submit('m2', { op: 'setmem', mib: 16384, max: true })).ok, true);
  assert.deepEqual(s.calls, [[...BASE, 'setmem', 'win11', String(16384 * 1024), '--current'], [...BASE, 'setmaxmem', 'win11', String(16384 * 1024), '--config']]);
  s.calls.length = 0;
  for (const bad of [0, -5, 1.5, '16G', 99999999]) assert.equal((await s.submit('bad' + String(bad), { op: 'setmem', mib: bad })).ok, false);
  assert.equal(s.calls.length, 0);
});

test('libvirt broker: exec runs through the guest agent and returns decoded output and exit code', async (t) => {
  const s = setup(t, {
    handler: (argv) => {
      const cmd = JSON.parse(argv[argv.indexOf('qemu-agent-command') + 2]);
      if (cmd.execute === 'guest-exec') return { code: 0, stdout: JSON.stringify({ return: { pid: 77 } }), stderr: '' };
      if (cmd.execute === 'guest-exec-status') return { code: 0, stdout: JSON.stringify({ return: { exited: true, exitcode: 3, 'out-data': b64('hello'), 'err-data': b64('oops') } }), stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }
  });
  const r = await s.submit('e1', { op: 'exec', path: 'C:\\\\Windows\\\\System32\\\\cmd.exe', args: ['/c', 'dir'] });
  assert.equal(r.ok, false); // a nonzero guest exit code is not ok
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout, 'hello');
  assert.equal(r.stderr, 'oops');
  assert.deepEqual(s.calls[0].slice(0, 4), [...BASE, 'qemu-agent-command'.length ? 'qemu-agent-command' : '', 'win11'].slice(0, 4));
  const first = JSON.parse(s.calls[0][s.calls[0].indexOf('qemu-agent-command') + 2]);
  assert.equal(first.execute, 'guest-exec');
  assert.deepEqual(first.arguments.arg, ['/c', 'dir']);
});

test('libvirt broker: pull copies one guest file into the agent results folder', async (t) => {
  const chunks = [b64('abc'), b64('def')];
  let n = 0;
  const s = setup(t, {
    handler: (argv) => {
      const cmd = JSON.parse(argv[argv.indexOf('qemu-agent-command') + 2]);
      if (cmd.execute === 'guest-file-open') return { code: 0, stdout: JSON.stringify({ return: 5 }), stderr: '' };
      if (cmd.execute === 'guest-file-read') { const i = n++; return { code: 0, stdout: JSON.stringify({ return: { count: 3, 'buf-b64': chunks[i], eof: i === 1 } }), stderr: '' }; }
      if (cmd.execute === 'guest-file-close') return { code: 0, stdout: JSON.stringify({ return: {} }), stderr: '' };
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }
  });
  const r = await s.submit('p1', { op: 'pull', guestPath: 'C:\\\\out\\\\build.zip' });
  assert.equal(r.ok, true);
  assert.equal(path.dirname(r.file), path.join(s.dir, 'libvirt-results', 'p1.out'));
  assert.equal(path.basename(r.file), 'build.zip');
  assert.equal(fs.readFileSync(r.file, 'utf8'), 'abcdef');
});

test('libvirt broker: define, undefine, attach-device and other ops are refused and never reach virsh', async (t) => {
  const s = setup(t);
  for (const op of ['define', 'undefine', 'attach-device', 'detach-device', 'edit', 'console', 'dumpxml', 'migrate', 'qemu-agent-command', 'create', '--help', '']) {
    const r = await s.submit('x-' + op.replace(/[^a-z]/g, '_'), { op, xml: '<domain/>' });
    assert.equal(r.ok, false, op);
    assert.match(r.error, /refused|not allowed/i);
  }
  assert.equal(s.calls.length, 0);
});

test('libvirt broker: an operation on another domain is refused', async (t) => {
  const s = setup(t);
  for (const domain of ['ubuntu', 'win11-clone', 'win11 --force', '$(id)', '']) {
    const r = await s.submit('d-' + domain.replace(/[^a-z0-9]/g, '_'), { op: 'start', domain });
    assert.equal(r.ok, false, domain);
  }
  assert.equal((await s.submit('d-ok', { op: 'start', domain: 'win11' })).ok, true);
  assert.equal(s.calls.length, 1);
});

test('libvirt broker: an agent without an open libvirt card is refused', async (t) => {
  const s = setup(t, { allowed: false });
  const r = await s.submit('n1', { op: 'start' });
  assert.equal(r.ok, false);
  assert.match(r.error, /no open libvirt card/);
  assert.equal(s.calls.length, 0);
});

test('libvirt broker: the worker jail has no libvirt socket path', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-jail-'));
  try {
    const f = { home: path.join(base, 'home'), hive: path.join(base, 'hive'), scratch: path.join(base, 'scratch'), agentDir: path.join(base, 'hive', 'agents', 'a1'), project: path.join(base, 'proj') };
    for (const d of Object.values(f)) fs.mkdirSync(d, { recursive: true });
    fs.mkdirSync(path.join(f.scratch, 'a1'), { recursive: true });
    const plan = jailPlan({ provider: 'claude', agentId: 'a1', home: f.home, agentDir: f.agentDir, hiveRoot: f.hive, scratchRoot: f.scratch, cwd: f.project, extraWritable: [], runtimeDirs: [], mainTrees: [] });
    assert.doesNotMatch(jailArgv(plan.plan, ['true']).join(' '), /libvirt|\/run\/libvirt/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'src/main/agentJail.ts'), 'utf8'), /libvirt/i);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('libvirt broker: the worker prompt states the limits and stays short', () => {
  const m = /const LIBVIRT_PROMPT = ([\s\S]*?);\n/.exec(fs.readFileSync(path.join(root, 'src/main/hivePrompts.ts'), 'utf8'));
  assert.ok(m, 'LIBVIRT_PROMPT exists');
  const text = m[1];
  assert.ok(text.length < 480, 'prompt length ' + text.length);
  assert.match(text, /win11/);
  assert.match(text, /libvirt-requests/);
  assert.match(text, /no define|never define|only/i);
});

test('libvirt broker: symlinked results targets are never followed', async (t) => {
  const s = setup(t, {
    handler: (argv) => {
      const cmd = JSON.parse(argv[argv.indexOf('qemu-agent-command') + 2]);
      if (cmd.execute === 'guest-file-open') return { code: 0, stdout: JSON.stringify({ return: 5 }), stderr: '' };
      if (cmd.execute === 'guest-file-read') return { code: 0, stdout: JSON.stringify({ return: { 'buf-b64': b64('GUEST'), eof: true } }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ return: {} }), stderr: '' };
    }
  });
  const victim = path.join(path.dirname(s.dir), 'victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, '.bashrc'), 'orig');
  const res = path.join(s.dir, 'libvirt-results');
  fs.mkdirSync(res);
  fs.symlinkSync(victim, path.join(res, 'p9.out'));
  fs.writeFileSync(path.join(victim, 'p9.json'), 'orig');
  fs.symlinkSync(path.join(victim, 'p9.json'), path.join(res, 'p9.json'));
  const r = await s.submit('p9', { op: 'pull', guestPath: 'C:\\x\\.bashrc' });
  assert.equal(fs.readFileSync(path.join(victim, '.bashrc'), 'utf8'), 'orig');
  assert.equal(fs.readFileSync(path.join(victim, 'p9.json'), 'utf8'), 'orig');
  assert.deepEqual(fs.readdirSync(victim).sort(), ['.bashrc', 'p9.json']);
  assert.equal(r.ok, true);
  // the whole results dir symlinked
  fs.rmSync(res, { recursive: true, force: true });
  fs.symlinkSync(victim, res);
  await s.submit('p10', { op: 'start' });
  assert.deepEqual(fs.readdirSync(victim).sort(), ['.bashrc', 'p9.json']);
});

test('libvirt broker: pull fails on empty reads without eof instead of looping', async (t) => {
  const s = setup(t, {
    handler: (argv) => {
      const cmd = JSON.parse(argv[argv.indexOf('qemu-agent-command') + 2]);
      if (cmd.execute === 'guest-file-open') return { code: 0, stdout: JSON.stringify({ return: 5 }), stderr: '' };
      if (cmd.execute === 'guest-file-read') return { code: 0, stdout: JSON.stringify({ return: { 'buf-b64': '' } }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ return: {} }), stderr: '' };
    }
  });
  const r = await s.submit('p11', { op: 'pull', guestPath: 'C:\\x\\a.bin' });
  assert.equal(r.ok, false);
  assert.match(r.error, /empty reads/);
});

test('libvirt broker: a symlinked requests dir or request file is never read or deleted', async (t) => {
  const s = setup(t);
  const victim = path.join(path.dirname(s.dir), 'victim2');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'v1.json'), JSON.stringify({ op: 'start' }));
  // request file that is a link
  fs.writeFileSync(path.join(victim, 'target.json'), JSON.stringify({ op: 'start' }));
  fs.symlinkSync(path.join(victim, 'target.json'), path.join(s.dir, 'libvirt-requests', 'l1.json'));
  const broker = s.broker;
  await broker.tick();
  assert.equal(fs.existsSync(path.join(victim, 'target.json')), true);
  assert.equal(s.calls.length, 0);
  // whole requests dir a link
  fs.rmSync(path.join(s.dir, 'libvirt-requests'), { recursive: true, force: true });
  fs.symlinkSync(victim, path.join(s.dir, 'libvirt-requests'));
  await broker.tick();
  assert.deepEqual(fs.readdirSync(victim).sort(), ['target.json', 'v1.json']);
  assert.equal(s.calls.length, 0);
});

test('libvirt broker: pull of a guest path ending in .. never removes the results dir', async (t) => {
  const s = setup(t, {
    handler: (argv) => {
      const cmd = JSON.parse(argv[argv.indexOf('qemu-agent-command') + 2]);
      if (cmd.execute === 'guest-file-open') return { code: 0, stdout: JSON.stringify({ return: 5 }), stderr: '' };
      if (cmd.execute === 'guest-file-read') return { code: 0, stdout: JSON.stringify({ return: { 'buf-b64': b64('G'), eof: true } }), stderr: '' };
      return { code: 0, stdout: JSON.stringify({ return: {} }), stderr: '' };
    }
  });
  for (const gp of ['C:\\x\\..', 'C:\\x\\.', '..']) {
    const r = await s.submit('p12', { op: 'pull', guestPath: gp });
    assert.ok(r, 'result written for ' + gp);
    assert.equal(r.ok, true);
    assert.equal(path.basename(path.dirname(r.file)), 'p12.out');
    assert.equal(fs.existsSync(r.file), true);
  }
});
