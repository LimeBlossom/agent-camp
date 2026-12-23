'use strict';

const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { homedir } = require('node:os');
const { join, delimiter } = require('node:path');
const { createInterface } = require('node:readline');
const installCommands = require('../src/shared/providerInstallCommands.json');

const providers = { claude: 'claude', codex: 'codex', antigravity: 'agy' };
const versionPattern = /^\d+\.\d+\.\d+$/;
const probeTimeout = 25_000;
const installerTimeout = 120_000;
const agyChangelog = 'https://raw.githubusercontent.com/google-antigravity/antigravity-cli/refs/heads/main/CHANGELOG.md';

function parseClaudeModels(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid Claude initialize model listing');
  const ids = rows.map(row => row?.resolvedModel ?? row?.value)
    .filter(id => typeof id === 'string' && /^claude-[a-z0-9-]+(?:\[1m\])?$/i.test(id))
    .map(id => id.replace(/\[1m\]$/i, ''));
  return [...new Set(ids)].map(id => ({ id }));
}

function parseAgyModels(output) {
  return output.trimEnd().split(/\r?\n/).map(line => {
    const row = /^([a-z0-9][a-z0-9.-]{0,119})\t([^\x00-\x1f\x7f]+)$/.exec(line);
    if (!row || !row[2].trim()) throw new Error('Invalid or empty agy models TSV');
    return { id: row[1], label: row[2].trim() };
  });
}

function modelKey(provider, id) {
  return (provider === 'claude' ? id.replace(/\[1m\]$/i, '') : id).toLowerCase();
}

async function checkModels({ catalog, state, today, listModels }) {
  const snapshots = { ...state.snapshots };
  const changes = {};
  const failures = {};
  await Promise.all(Object.keys(providers).map(async provider => {
    try {
      const rows = await listModels(provider);
      if (!Array.isArray(rows) || rows.length === 0) throw new Error('Empty model listing');
      if (rows.some(row => typeof row?.id !== 'string' || !row.id.trim())) throw new Error('Invalid model ID in listing');
      const entries = catalog.providers[provider];
      if (!Array.isArray(entries)) throw new Error('Missing catalog provider');

      const key = id => modelKey(provider, id);
      const known = new Set([
        ...entries.flatMap(entry => entry.id ? [key(entry.id)] : []),
        ...Object.keys(catalog.retired?.[provider] ?? {}).map(key),
      ]);
      const ids = [...new Set(rows.map(row => row.id))].sort();
      const offered = new Set(rows.flatMap(row => [key(row.id), ...(provider === 'antigravity' && row.label ? [key(row.label)] : [])]));
      const unavailable = entries.flatMap(entry => entry.id && !offered.has(key(entry.id)) ? [entry.id] : []).sort();
      const previous = snapshots[provider];
      const previousIds = new Set(previous?.ids ?? []);
      const liveIds = new Set(ids);
      // A listed or retired catalog ID is never news, even when it drops out of the
      // listing for a week and comes back; record an older ID once under "retired".
      const added = rows.filter(row => (!previous || !previousIds.has(row.id))
        && !known.has(key(row.id)) && (provider !== 'antigravity' || !row.label || !known.has(key(row.label))));
      const delta = {
        newIds: [...new Set(added.map(row => row.id))].sort(),
        goneIds: [...previousIds].filter(id => !liveIds.has(id)).sort(),
        unavailableCatalogIds: unavailable.filter(id => !previous?.unavailable.includes(id)),
      };
      if (Object.values(delta).some(ids => ids.length)) changes[provider] = delta;
      snapshots[provider] = { ids, unavailable };
    } catch (error) {
      failures[provider] = error.message;
    }
  }));
  return {
    changes, failures,
    state: { ...state, snapshots, retiredChecked: Object.keys(failures).length ? state.retiredChecked : today },
  };
}

function compareVersions(first, second) {
  if (!versionPattern.test(first) || !versionPattern.test(second)) throw new Error('Invalid stable CLI version');
  const a = first.split('.').map(Number);
  const b = second.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function planCliUpdates({ installedVersion, publishedVersion }) {
  const results = await Promise.all(Object.keys(providers).map(async provider => {
    try {
      const from = await installedVersion(provider);
      const to = await publishedVersion(provider);
      return compareVersions(from, to) < 0 ? { provider, update: { provider, from, to } } : { provider };
    } catch (error) {
      return { provider, failure: error.message };
    }
  }));
  return {
    updates: results.flatMap(row => row.update ? [row.update] : []),
    failures: Object.fromEntries(results.flatMap(row => row.failure ? [[row.provider, row.failure]] : [])),
  };
}

function run(command, args, { env = process.env, timeout = probeTimeout } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && command === 'agy' && args[0] === 'models' && /not logged into Antigravity/i.test(stderr)) {
        reject(new Error('Antigravity CLI is not signed in'));
      } else if (error) reject(new Error(`${command} ${args[0]} failed (${error.killed ? 'timeout' : error.code ?? 'unknown error'})`));
      else resolve(stdout);
    });
  });
}

async function withJsonLines(command, args, env, probe) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(probeTimeout), killSignal: 'SIGKILL' });
  child.on('error', () => { /* the stdout stream closes and next() reports failure */ });
  child.stdin.on('error', () => { /* likewise for a child that exited before the write */ });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const send = request => child.stdin.write(JSON.stringify(request) + '\n');
  const receive = async predicate => {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error(`${command} closed before returning a model listing`);
      const message = JSON.parse(line.value);
      if (predicate(message)) return message;
    }
  };
  try {
    return await probe(send, receive);
  } finally {
    child.stdin.destroy();
    child.kill('SIGKILL');
    await lines.return();
  }
}

const agyProbeEnv = () => ({ ...process.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
async function listModels(provider) {
  if (provider === 'antigravity') return parseAgyModels(await run('agy', ['models'], { env: agyProbeEnv() }));
  if (provider === 'claude') {
    const env = { ...process.env, DISABLE_AUTOUPDATER: '1' };
    return withJsonLines('claude', [
      '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--setting-sources', '',
    ], env, async (send, receive) => {
      const requestId = randomUUID();
      send({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } });
      const { response } = await receive(row => row.type === 'control_response' && row.response?.request_id === requestId);
      if (response.subtype !== 'success' || !response.response?.account) throw new Error('Claude initialization did not return account metadata');
      return parseClaudeModels(response.response.models);
    });
  }
  return withJsonLines('codex', ['app-server', '--stdio'], process.env, async (send, receive) => {
    let nextId = 0;
    const request = async (method, params) => {
      const id = ++nextId;
      send({ id, method, params });
      const reply = await receive(row => row.id === id);
      if (reply.error || !reply.result) throw new Error(`Codex ${method} returned an error`);
      return reply.result;
    };
    await request('initialize', { clientInfo: { name: 'camp_model_check', version: '1.0' } });
    send({ method: 'initialized' });
    const account = await request('account/read', { refreshToken: false });
    if (!account.account?.type) throw new Error('Codex has no authenticated account');
    const models = [];
    const cursors = new Set();
    let cursor;
    do {
      const page = await request('model/list', { includeHidden: false, limit: 100, cursor });
      if (!Array.isArray(page.data)) throw new Error('Invalid Codex model/list page');
      models.push(...page.data.map(row => ({ id: row.model })));
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw new Error('Invalid Codex model/list cursor');
      cursors.add(cursor);
    } while (cursor);
    return models;
  });
}

async function installedVersion(provider) {
  const command = providers[provider];
  if (!command) throw new Error('Unknown provider');
  const output = await run(command, ['--version'], provider === 'antigravity' ? { env: agyProbeEnv() } : undefined);
  const version = /(?:^|\s)(\d+\.\d+\.\d+)(?=\s|$)/.exec(output)?.[1];
  if (!version) throw new Error(`Unrecognized ${command} --version output`);
  return version;
}

async function publishedVersion(provider) {
  if (provider === 'antigravity') {
    // agy changelog silently falls back to the locally cached or embedded copy.
    const text = await run('curl', ['--fail', '--silent', '--show-error', '--location', agyChangelog]);
    const version = /^##\s+(?:\[)?v?(\d+\.\d+\.\d+)(?=[\s\]]|$)/m.exec(text)?.[1];
    if (!version) throw new Error('Antigravity changelog has no release heading');
    return version;
  }
  const pkg = installCommands[provider].split(' ').at(-1);
  return JSON.parse(await run('npm', ['view', pkg, 'dist-tags.latest', '--json', '--fetch-retries=0']));
}

function findExecutable(command) {
  for (const dir of process.env.PATH.split(delimiter)) {
    const file = join(dir, command);
    try { fs.accessSync(file, fs.constants.X_OK); return fs.realpathSync(file); } catch { /* next PATH entry */ }
  }
  return null;
}

async function installUpdate(update) {
  const before = await installedVersion(update.provider);
  if (compareVersions(before, update.to) >= 0) return { ...update, to: before };
  const nativeClaude = update.provider === 'claude' &&
    findExecutable('claude')?.startsWith(join(homedir(), '.local', 'share', 'claude', 'versions') + '/');
  const [command, ...args] = nativeClaude
    ? ['claude', 'install', update.to]
    : installCommands[update.provider].split(' ');
  await run(command, args, { timeout: installerTimeout });
  const after = await installedVersion(update.provider);
  if (compareVersions(after, update.to) < 0) throw new Error(`Installer completed but ${before} → ${after} did not reach ${update.to}`);
  return { ...update, from: before, to: after };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

function writeJson(file, data) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, file);
}

function weekOf(now) {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function reportLines(job) {
  return Object.keys(providers).flatMap(provider => {
    const change = job.changes[provider];
    const update = job.completed.find(row => row.provider === provider);
    const lines = [];
    if (change?.newIds.length) lines.push(`New model IDs: ${change.newIds.join(', ')}`);
    if (change?.goneIds.length) lines.push(`IDs gone from provider listing: ${change.goneIds.join(', ')}`);
    if (change?.unavailableCatalogIds.length) lines.push(`Catalog IDs missing from provider listing: ${change.unavailableCatalogIds.join(', ')}`);
    if (job.modelFailures[provider]) lines.push(`Model listing failed: ${job.modelFailures[provider]}`);
    if (job.cliFailures[provider]) lines.push(`CLI check or update failed: ${job.cliFailures[provider]}`);
    if (update) lines.push(`CLI version: ${update.from} → ${update.to}`);
    return lines.length ? [`### ${providers[provider]}`, '', ...lines.map(line => '- ' + line), ''] : [];
  });
}

/** Card 5368: ids in tasks-archive.jsonl (done cards swept out of tasks.json); a torn line is skipped. */
function archivedIds(root) {
  const ids = new Set();
  let text = '';
  try { text = fs.readFileSync(join(root, 'tasks-archive.jsonl'), 'utf8'); } catch { return ids; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { const card = JSON.parse(line); if (card && typeof card.id === 'string') ids.add(card.id); } catch { /* torn line */ }
  }
  return ids;
}

async function runWeekly({ mode, root, stateDir, now = new Date(), catalog, list = listModels,
  installed = installedVersion, published = publishedVersion, install = installUpdate }) {
  fs.mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const stateFile = join(stateDir, 'state.json');
  const pendingFile = join(stateDir, 'pending.json');
  const { godId } = readJson(join(root, 'registry.json'), {});
  if (typeof godId !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(godId)) throw new Error('Hive registry has no Boss ID');
  const outbox = join(root, 'agents', godId, 'outbox');
  function send(id, message) {
    const file = id + '.json';
    const path = join(outbox, file);
    if (!fs.existsSync(path) && !fs.existsSync(join(outbox, '.sent', file))) writeJson(path, message);
  }
  function finish(job) {
    const lines = reportLines(job);
    const id = 'camp-weekly-model-check-' + job.week;
    if (lines.length && !readJson(join(root, 'tasks.json'), { tasks: [] }).tasks.some(task => task.id === id) && !archivedIds(root).has(id)) {
      send(id, {
        to: 'harness', act: 'task-create', body: {
          id, title: 'Weekly model and CLI check · ' + job.week,
          assignee: godId, project: 'PokeCamp', priority: 'medium', status: 'todo', kind: 'research',
          description: [...lines, 'Tokens: zero model turns in the scheduled checker.'].join('\n'),
        },
      });
    }
    writeJson(stateFile, { ...job.state, lastWeek: job.week, retiredChecked:
      Object.keys(job.cliFailures).length ? job.previousCleanDate : job.state.retiredChecked });
  }

  const state = readJson(stateFile, {});
  const week = weekOf(now);
  let job = readJson(pendingFile, null);
  if (job && state.lastWeek === job.week) {
    fs.unlinkSync(pendingFile);
    job = null;
  }
  if (mode === 'apply') {
    if (!job) return;
    while (job.updates.length) {
      const update = job.updates[0];
      try { job.completed.push(await install(update)); }
      catch (error) { job.cliFailures[update.provider] = error.message; }
      job.updates.shift();
      writeJson(pendingFile, job);
    }
    finish(job);
    fs.unlinkSync(pendingFile);
    return;
  }
  if (state.lastWeek === week) return;
  if (job && job.week !== week) {
    for (const update of job.updates) job.cliFailures[update.provider] = 'Idle restart did not apply the queued update during its check week';
    finish(job);
    fs.unlinkSync(pendingFile);
    job = null;
  }
  if (!job) {
    const base = readJson(stateFile, {});
    const [models, cli] = await Promise.all([
      checkModels({ catalog, state: base, today: now.toISOString().slice(0, 10), listModels: list }),
      planCliUpdates({ installedVersion: installed, publishedVersion: published }),
    ]);
    job = {
      week, state: models.state, previousCleanDate: base.retiredChecked, changes: models.changes,
      modelFailures: models.failures, cliFailures: cli.failures, updates: cli.updates, completed: [],
    };
    if (!job.updates.length) { finish(job); return; }
    writeJson(pendingFile, job);
  }
  // A refused restart leaves pending.json behind once the harness has filed the
  // message, so each later scan this week sends a fresh one until boot applies it.
  const restartId = tries => 'camp-weekly-cli-restart-' + week + (tries > 1 ? '-' + tries : '');
  const tries = job.restartTries ?? 0;
  if (tries && fs.existsSync(join(outbox, restartId(tries) + '.json'))) return;
  job.restartTries = tries + 1;
  writeJson(pendingFile, job);
  send(restartId(job.restartTries), { to: 'harness', act: 'restart-camp', body: { when: 'now' } });
}

if (require.main === module) {
  const mode = process.argv[2];
  if (mode !== 'scan' && mode !== 'apply') throw new Error('Expected scan or apply');
  const root = process.env.HIVE_ROOT ?? join(homedir(), 'HarnessAgents', 'hive');
  const stateDir = process.env.CAMP_WEEKLY_MODEL_STATE ?? join(homedir(), '.claude', 'state', 'camp-weekly-model-check');
  const catalog = require('../src/shared/modelCatalog.json');
  runWeekly({ mode, root, stateDir, catalog }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { checkModels, parseAgyModels, parseClaudeModels, planCliUpdates, runWeekly };
