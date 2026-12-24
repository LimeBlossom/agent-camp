'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { until } = require('../test-support/wait.cjs');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');
const { startPhoneServer } = loadTs('src/main/phone.ts');

const worker = (patch = {}) => ({
  id: 'fuecoco', name: 'Fuecoco', status: 'working', provider: 'codex',
  command: 'codex', ptyId: 'pty-1', model: 'gpt-6-sol', liveModel: 'gpt-6.1-sol', ...patch,
});

// Exercise the real state projection without binding the production phone port.
function phone(initialAgents) {
  let handler, agents = initialAgents;
  const originalCreate = http.createServer, originalInterfaces = os.networkInterfaces;
  try {
    os.networkInterfaces = () => ({ tailscale0: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] });
    http.createServer = (callback) => { handler = callback; return { on() {}, listen() {} }; };
    assert.ok(startPhoneServer({
      token: () => 'secret', state: () => ({ agents }), tasks: () => ({ tasks: [] }),
      patchTask: () => false, sendToGod() {}, enqueue: () => false, roots: () => [],
    }));
  } finally {
    http.createServer = originalCreate;
    os.networkInterfaces = originalInterfaces;
  }
  return {
    setAgents(next) { agents = next; },
    snapshot() {
      let status, payload;
      handler({ url: '/api/state', method: 'GET', headers: { authorization: 'Bearer secret' } }, {
        writeHead(code) { status = code; }, end(raw) { payload = JSON.parse(raw); },
      });
      assert.equal(status, 200);
      return payload;
    },
  };
}

class Node {
  constructor(tag) {
    this.tagName = tag; this.childNodes = []; this.parentNode = null;
    this.dataset = {}; this.className = ''; this.attrs = {}; this.style = {};
  }
  get children() { return this.childNodes.filter((n) => n.tagName !== '#text'); }
  get lastElementChild() { return this.children.at(-1) || null; }
  appendChild(n) { return this.insertBefore(n, null); }
  insertBefore(n, ref) {
    if (n.parentNode) n.parentNode.removeChild(n);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, n);
    n.parentNode = this; return n;
  }
  removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
  set textContent(value) { this.childNodes = []; if (value) this.appendChild(text(value)); }
  get textContent() { return this.tagName === '#text' ? this.data : this.childNodes.map((n) => n.textContent).join(''); }
  setAttribute(k, v) { this.attrs[k] = v; }
  getAttribute(k) { return this.attrs[k]; }
  all(pred) { return this.childNodes.flatMap((n) => [...(pred(n) ? [n] : []), ...n.all(pred)]); }
}
function text(value) { const n = new Node('#text'); n.data = String(value); return n; }
const tick = () => new Promise((resolve) => setImmediate(resolve));
const hasClass = (node, cls) => node.className.split(/\s+/).includes(cls);

async function page(server) {
  const body = new Node('BODY'), ids = {};
  for (const match of PHONE_PAGE.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)) {
    ids[match[2]] = body.appendChild(new Node(match[1].toUpperCase()));
  }
  for (const match of PHONE_PAGE.matchAll(/<button\b[^>]*data-tab="([^"]+)"[^>]*>/g)) {
    const b = ids.nav.appendChild(new Node('BUTTON')); b.dataset.tab = match[1];
  }
  let timer;
  vm.runInNewContext(PHONE_PAGE.split('<script>')[1].split('</script>')[0], {
    document: {
      hidden: false, activeElement: null,
      createElement: (tag) => new Node(tag.toUpperCase()), createTextNode: text,
      getElementById: (id) => ids[id] || null, addEventListener() {},
      querySelectorAll: (sel) => sel === 'nav button' ? ids.nav.children : body.all((n) =>
        sel.startsWith('.') ? hasClass(n, sel.slice(1)) : n.tagName === sel.toUpperCase()),
    },
    location: { hash: '#secret', pathname: '/', search: '' }, history: { replaceState() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { scrollY: 0, scrollTo() {} }, URLSearchParams,
    fetch: async () => ({ status: 200, json: async () => server.snapshot() }),
    setInterval(fn) { timer = fn; },
  });
  await tick(); await tick();
  return {
    row(name) {
      const label = ids.main.all((n) => hasClass(n, 'name') && n.textContent === name)[0];
      assert.ok(label, `floor must show ${name}`);
      let row = label.parentNode;
      while (row && !hasClass(row, 'row')) row = row.parentNode;
      assert.ok(row, 'name must belong to an agent header row');
      return row;
    },
    async poll() { timer(); await tick(); await tick(); },
  };
}

function expectModel(row, model) {
  assert.ok(row.textContent.includes(model), `model ${model} must render beside the name; got ${JSON.stringify(row.textContent)}`);
  assert.ok(row.textContent.indexOf(model) > row.textContent.indexOf('Fuecoco'), 'model must follow the agent name');
  assert.ok(row.all((n) => hasClass(n, 'status') && n.textContent === 'working').length, 'status must remain in the row');
}

test('phone floor shows each current live model beside its agent name, ahead of configured model', async () => {
  const p = await page(phone([
    worker(), worker({ id: 'other', name: 'Totodile', liveModel: 'gpt-6-astra' }),
  ]));
  expectModel(p.row('Fuecoco'), 'gpt-6.1-sol');
  assert.ok(p.row('Totodile').textContent.includes('gpt-6-astra'), 'second agent must show its own model');
  assert.ok(!p.row('Fuecoco').textContent.includes('gpt-6-sol'), 'configured model must not replace the live model');
});

test('phone floor falls back to the configured model when no live model is reported', async () => {
  const p = await page(phone([worker({ liveModel: undefined })]));
  expectModel(p.row('Fuecoco'), 'gpt-6-sol');
});

test('phone floor leaves no model placeholder or separator when no model is reported', async () => {
  for (const absent of [undefined, null, '']) {
    const p = await page(phone([worker({ liveModel: absent, model: absent })]));
    assert.equal(p.row('Fuecoco').textContent.replace(/\s+/g, ''), 'Fuecocoworking',
      'missing model must not add default, undefined, null, provider-only labels or punctuation');
  }
});

test('phone floor updates the model on polling and removes it when no longer reported', async () => {
  const server = phone([worker()]), p = await page(server);
  expectModel(p.row('Fuecoco'), 'gpt-6.1-sol');
  server.setAgents([worker({ liveModel: 'gpt-6-astra' })]);
  await p.poll();
  expectModel(p.row('Fuecoco'), 'gpt-6-astra');
  assert.ok(!p.row('Fuecoco').textContent.includes('gpt-6.1-sol'), 'old model must disappear');
  server.setAgents([worker({ model: undefined, liveModel: undefined })]);
  await p.poll();
  assert.equal(p.row('Fuecoco').textContent.replace(/\s+/g, ''), 'Fuecocoworking');
});

// The VM DOM above cannot measure layout. Use an installed browser for this assertion;
// PHONE_TEST_BROWSER can select Chrome/Chromium on machines without these Linux paths.
const browser = process.env.PHONE_TEST_BROWSER || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
// One shared Chrome run measures both widths; isolate HOME/XDG/DBus/DISPLAY so Chrome never
// blocks on ~/.config, dconf, X11, or a host D-Bus session under full-suite load.
// The profile lives on tmpfs when there is one: Chrome's startup and shutdown fsyncs on the profile are
// what stall under disk writeback, and a RAM-backed profile has no disk to wait on.
// Chrome bundles a fontconfig whose cache format the system cache lacks, so a fresh XDG_CACHE_HOME makes every launch
// rescan all installed fonts (disk-bound, unbounded under writeback). One cache shared across launches and runs fixes it;
// /var/tmp (not TMPDIR, which run-suite points at a per-run folder; not HOME, read-only in the jail) outlives the suite run.
// The first of these that is writable wins (the jail makes /var/tmp read-only; /dev/shm is tmpfs).
function fontCacheDir() {
  for (const root of ['/var/tmp', '/dev/shm', os.tmpdir()]) {
    const dir = path.join(root, `phone-floor-model-chrome-${os.userInfo().uid}`);
    try { fs.mkdirSync(dir, { recursive: true }); return dir; } catch { /* try the next root */ }
  }
  throw new Error('no writable directory for the shared font cache');
}
const FONT_CACHE_DIR = fontCacheDir();
const PROFILE_ROOT = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
// --dump-dom prints the whole document and only then shuts Chrome down. That shutdown makes serial
// fsyncs on the profile, and on the merge gate's disk-backed TMPDIR under suite load it took longer
// than the launch deadline this test once set, with the complete result already printed. So the
// closing tag ends the run: the dump is the result, and the browser is killed rather than awaited.
const DUMP_END = /<\/html>\s*$/;
// No deadline, retry or kill wait: on a loaded host a launch is slow, not stuck, and any wall-clock
// bound set here turns that into a red. The runner's per-test timeout is the only cap. The browser runs
// detached, so both ways that cap ends a launch have to take its process group along: t.signal when
// only the test times out, process exit when `node --test` ends the whole file.
// opts lets a test swap the binary and the kill, and hear the stderr as it arrives.
const VIRTUAL_TIME_BUDGET_MS = 1000;
function launchBrowser(host, profile, opts = {}) {
  const bin = opts.browser || browser;
  const { signal } = opts;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    // Chrome puts its SingletonSocket under TMPDIR, and a unix socket path tops out near 108 bytes; the suite's nested
    // TMPDIR is longer than that and Chrome aborts at launch. The profile sits on a short root, so it is TMPDIR too.
    const env = { ...process.env, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: FONT_CACHE_DIR, TMPDIR: profile };
    for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) delete env[key];
    const child = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`,
      '--disable-background-networking', '--disable-component-update', '--disable-extensions',
      '--disable-sync', '--disable-crash-reporter', '--mute-audio', '--enable-logging=stderr',
      '--dump-dom', `--virtual-time-budget=${VIRTUAL_TIME_BUDGET_MS}`, '--window-size=800,1000',
      pathToFileURL(host).href], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '', stderr = '', outcome = null;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    const kill = opts.kill ? () => opts.kill(child) : killGroup;
    const deliver = () => { signal?.removeEventListener('abort', cancel); process.removeListener('exit', killGroup); outcome.error ? reject(outcome.error) : resolve(outcome.dom); };
    // A finished dump decides the run at once and kills the browser; the outcome is delivered when
    // the browser has exited, so the caller never removes a profile a live Chrome holds.
    const decide = (result) => { if (outcome) return; outcome = result; kill(); };
    // A cancel always kills the real group, also after a dump whose kill has not taken.
    function cancel() {
      outcome ??= { error: new Error(`browser cancelled (stdout=${stdout.length}): ${stderr.slice(-2000)}`) };
      killGroup();
    }
    signal?.addEventListener('abort', cancel, { once: true });
    // test-support/load-ts.cjs turns the runner's SIGTERM into process.exit, so 'exit' is the last chance.
    process.once('exit', killGroup);
    child.stdout.on('data', (s) => { stdout += s; if (DUMP_END.test(stdout)) decide({ dom: stdout }); });
    child.stderr.on('data', (s) => { stderr += s; opts.onStderr?.(stderr); });
    child.on('error', (err) => { outcome ??= { error: err }; deliver(); });
    child.on('exit', () => { if (outcome) deliver(); });
    // A browser that ends by itself first is judged once all its output is read.
    child.on('close', (code) => {
      outcome ??= code === 0 ? { dom: stdout } : { error: new Error(`browser exit ${code}: ${stderr.slice(-2000)}`) };
      deliver();
    });
  });
}
// A fake browser: a node script, so a test can gate what it prints and when it exits.
function fakeBrowser(dir, body) {
  const file = path.join(dir, 'fake-browser');
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\nconst fs = require('node:fs');\n${body}\n`, { mode: 0o755 });
  return file;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
const skipFake = process.platform === 'win32' && 'the fake browser is a POSIX shebang script';
// Settles to a value either way, so a launch that rejects early never goes unhandled.
const settled = (promise) => promise.then((dom) => ({ dom }), (error) => ({ error }));

test('launchBrowser waits for a slow browser dump however long it takes', { skip: skipFake }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-slow-'));
  const up = path.join(dir, 'up'), gate = path.join(dir, 'gate');
  const fake = fakeBrowser(dir, `fs.writeFileSync(${JSON.stringify(up)}, '');
(function wait() { if (fs.existsSync(${JSON.stringify(gate)})) return fs.writeSync(1, '<html>slow</html>'); setTimeout(wait, 10); })();`);
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let done = false;
    const launch = settled(launchBrowser('/x/host.html', dir, { browser: fake, signal: t.signal })).finally(() => { done = true; });
    t.mock.timers.tick(10 * 60 * 1000);
    t.mock.timers.reset();
    // A launch that already gave up has killed the fake, which may never have written `up`.
    await until(() => done || fs.existsSync(up));
    fs.writeFileSync(gate, '');
    assert.deepEqual(await launch, { dom: '<html>slow</html>' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launchBrowser waits for a killed browser to exit however long it takes', { skip: skipFake }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-exit-'));
  const fake = fakeBrowser(dir, `fs.writeSync(1, '<html></html>'); setInterval(() => {}, 1000);`);
  let child, asked = false, done = false;
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // The kill is withheld: the exit happens only when this test lets it.
    const launch = settled(launchBrowser('/x/host.html', dir, { browser: fake, signal: t.signal, kill: (c) => { child = c; asked = true; } }))
      .finally(() => { done = true; });
    while (!asked && !done) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(10 * 60 * 1000);
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false, 'nothing may be delivered while the browser is still running');
    child.kill('SIGKILL');
    assert.deepEqual(await launch, { dom: '<html></html>' });
  } finally {
    if (child) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launchBrowser kills the browser group and names the cancel when its signal aborts', { skip: skipFake }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-cancel-'));
  const pids = path.join(dir, 'pids');
  const fake = fakeBrowser(dir, `const g = require('node:child_process').spawn('sleep', ['300'], { stdio: 'ignore' });
fs.writeSync(2, 'fake browser stuck\\n');
fs.writeFileSync(${JSON.stringify(pids + '.tmp')}, JSON.stringify([process.pid, g.pid]));
fs.renameSync(${JSON.stringify(pids + '.tmp')}, ${JSON.stringify(pids)});
setInterval(() => {}, 1000);`);
  const cancel = new AbortController();
  let started = [], heard = false, done = false;
  try {
    const launch = settled(launchBrowser('/x/host.html', dir, { browser: fake, signal: AbortSignal.any([cancel.signal, t.signal]), onStderr: (s) => { heard = s.includes('fake browser stuck'); } }))
      .finally(() => { done = true; });
    // stderr and the pid file arrive separately, so seeing the file does not mean the line has been read.
    await until(() => done || (heard && fs.existsSync(pids)));
    started = JSON.parse(fs.readFileSync(pids, 'utf8'));
    cancel.abort();
    const { error } = await launch;
    assert.match(String(error && error.message), /^browser cancelled \(stdout=0\): [\s\S]*fake browser stuck/);
    await until(() => !started.some(alive));
  } finally {
    for (const pid of started) try { process.kill(pid, 'SIGKILL'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Chrome bundles its own fontconfig (cache format 11, while the system cache in /var/cache is format 9),
// so a cache dir inside the per-launch profile makes every launch rescan every installed font: about
// 400 font files read from disk, which stalled launches for tens of seconds under the
// merge gate's IO load (stdout=0). Launches must share one font cache that outlives the profile.
test('launchBrowser points Chrome\'s TMPDIR at the profile, not the suite\'s long TMPDIR', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-sock-'));
  const fake = path.join(dir, 'fake-browser.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "<html>$TMPDIR</html>"\n', { mode: 0o755 });
  try {
    const profile = path.join(dir, 'chrome-a');
    fs.mkdirSync(profile);
    const dom = await launchBrowser('/x/host.html', profile, { browser: fake, signal: t.signal });
    assert.equal(dom.trim().replace(/^<html>|<\/html>$/g, ''), profile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('launchBrowser gives every launch the same font cache, outside its profile', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-cache-'));
  const fake = path.join(dir, 'fake-browser.sh');
  fs.writeFileSync(fake, '#!/bin/sh\necho "<html>$XDG_CACHE_HOME</html>"\n', { mode: 0o755 });
  const cacheOf = (dom) => dom.trim().replace(/^<html>|<\/html>$/g, '');
  try {
    const profiles = [path.join(dir, 'chrome-a'), path.join(dir, 'chrome-b')];
    const caches = [];
    for (const profile of profiles) {
      fs.mkdirSync(profile);
      caches.push(cacheOf(await launchBrowser('/x/host.html', profile, { browser: fake })));
    }
    assert.ok(caches[0], 'the browser must get a cache dir');
    assert.equal(caches[1], caches[0], 'both launches must share one font cache');
    for (const profile of profiles) {
      assert.ok(path.relative(profile, caches[0]).startsWith('..'), `cache ${caches[0]} must not live in profile ${profile}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
const skipLayout = !browser && 'Chrome/Chromium unavailable; set PHONE_TEST_BROWSER';
// Writes host.html with one iframe per width over phone.html, runs one Chrome on it and returns the
// measurements each iframe posted, keyed by viewport width.
async function measureLayout(dir, widths, signal) {
  const host = path.join(dir, 'host.html');
  fs.writeFileSync(host, `<script>var results = {}; addEventListener('message', function (ev) {
    results[ev.data.viewport] = ev.data;
    if (Object.keys(results).length === ${widths.length}) {
      var out = document.createElement('pre'); out.id = 'geometry';
      out.textContent = JSON.stringify(results); document.body.appendChild(out);
    }
  });</script>${widths.map((w) => `<iframe style="border:0;width:${w}px;height:844px" src="phone.html#secret"></iframe>`).join('')}`);
  const output = await launchBrowser(host, fs.mkdtempSync(path.join(dir, 'chrome-')), { signal });
  const match = output.match(/<pre id="geometry">([^<]+)<\/pre>/);
  assert.ok(match, 'browser must report layout measurements');
  return JSON.parse(match[1]);
}
// Chrome's helper processes were killed mid-shutdown and can finish one last write as they die.
const removeLayoutDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// --virtual-time-budget counts virtual time only, so wall time spent in page script cannot expire it.
// Each iframe burns by the clock (Date.now runs on during a synchronous script) for longer than the whole budget.
test('headless layout dump keeps geometry when the iframes burn wall time', { skip: skipLayout }, async (t) => {
  const widths = [320, 390];
  const BURN_MS = VIRTUAL_TIME_BUDGET_MS * 1.5;
  const dir = fs.mkdtempSync(path.join(PROFILE_ROOT, 'phone-burn-'));
  try {
    fs.writeFileSync(path.join(dir, 'phone.html'), `<script>var from = Date.now(), burned = 0; while (burned < ${BURN_MS}) burned = Date.now() - from;
      setTimeout(function () { parent.postMessage({ viewport: innerWidth, burned: burned }, '*'); }, 300);</script>`);
    const results = await measureLayout(dir, widths, t.signal);
    assert.deepEqual(Object.keys(results).map(Number), widths);
    for (const width of widths) assert.ok(results[width].burned >= BURN_MS, `${width}px burned ${results[width].burned}ms`);
  } finally {
    removeLayoutDir(dir);
  }
});
test('long model ID keeps name and status inside the phone row at narrow widths', { skip: skipLayout }, async (t) => {
  const model = 'gpt-' + 'long-model-identifier-'.repeat(16);
  // The page renders only after this stubbed fetch resolves; a delay past the old fixed 100ms probe timer makes the race deterministic (fails on the parent, passes with the render wait).
  const FETCH_DELAY_MS = 300;
  const state = phone([worker({ liveModel: model })]).snapshot();
  const probe = `
    // Measure once the page has rendered the long-model row, not after a fixed delay. Timers, not rAF: virtual time never paints.
    function ready() {
      var found = document.querySelector('main .name');
      var host = found && found.closest('.row');
      return !!host && host.textContent.includes(${JSON.stringify(model)});
    }
    function measure() {
      var name = document.querySelector('main .name');
      var row = name && name.closest('.row');
      var status = row && row.querySelector('.status');
      var rect = row && row.getBoundingClientRect();
      var s = status && status.getBoundingClientRect();
      var n = name && name.getBoundingClientRect();
      var result = {
        viewport: innerWidth,
        modelPresent: !!row && row.textContent.includes(${JSON.stringify(model)}),
        pageFits: document.documentElement.scrollWidth <= innerWidth,
        rowFits: !!rect && rect.left >= 0 && rect.right <= innerWidth,
        nameFits: !!n && n.width > 0 && n.left >= rect.left && n.right <= rect.right + 1,
        statusFits: !!s && s.width > 0 && s.left >= rect.left && s.right <= rect.right + 1 && s.top >= rect.top && s.bottom <= rect.bottom + 1,
        noOverlap: !!n && !!s && (n.right <= s.left || n.bottom <= s.top || s.bottom <= n.top)
      };
      parent.postMessage(result, '*');
    }
    function waitForRow() { if (ready()) measure(); else setTimeout(waitForRow, 5); }
    waitForRow();
  `;
  const html = PHONE_PAGE.replace('<script>', `<script>window.fetch = async function () { await new Promise(function (r) { setTimeout(r, ${FETCH_DELAY_MS}); }); return { status: 200, json: async function () { return ${JSON.stringify(state)}; } }; };</script><script>`)
    .replace('</body>', `<script>${probe}</script></body>`);
  // Pages load from disk: inside a hive jail Chrome can open no inet socket, and its default
  // profile under ~/.config is read-only, so each run gets its own profile folder.
  const dir = fs.mkdtempSync(path.join(PROFILE_ROOT, 'phone-row-'));
  fs.writeFileSync(path.join(dir, 'phone.html'), html);
  try {
    const widths = [320, 390];
    const results = await measureLayout(dir, widths, t.signal);
    for (const width of widths) {
      const result = results[width];
      assert.ok(result, `missing layout measurement for ${width}px`);
      assert.equal(result.viewport, width, 'layout must use the requested phone viewport');
      assert.equal(result.modelPresent, true, `${width}px: long model must render in the name row`);
      for (const key of ['pageFits', 'rowFits', 'nameFits', 'statusFits', 'noOverlap']) {
        assert.equal(result[key], true, `${width}px: ${key}; ${JSON.stringify(result)}`);
      }
    }
  } finally {
    removeLayoutDir(dir);
  }
});
