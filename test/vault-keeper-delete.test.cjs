const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { verifiedKeeperOriginals, protectedKeeperFiledCopies } = loadTs('src/main/vaultKeeper.ts');
const { guardShellCommand } = loadTs('src/main/agentGuard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

const entryName = '20261130T192809Z-bulbasaur-muek49ok-wwr-battle-hud-colour-selection.md';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-vault-keeper-'));
  const vault = path.join(root, 'vault-inbox');
  const doneDir = path.join(vault, '.done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(vault, 'KEEPER'), 'fennekin-muh8hl93\n');
  const bytes = Buffer.from('verified content\n');
  const disposition = '\nkeeper: written UI Polish Punch-List ca68bbf\n';
  fs.writeFileSync(path.join(vault, entryName), bytes);
  const filed = path.join(doneDir, entryName);
  fs.writeFileSync(filed, Buffer.concat([bytes, Buffer.from(disposition)]));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, vault, doneDir, pending: path.join(vault, entryName), filed };
}

test('the keeper can retry filing only an identical pending original with a keeper disposition', (t) => {
  const f = fixture(t);
  assert.deepEqual(verifiedKeeperOriginals('fennekin-muh8hl93', f.root), [f.pending]);
  const verdict = guardShellCommand(`rm '${f.pending}'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
    pushRepos: [], isBoss: false
  });
  assert.equal(verdict.deny, null);
});

test('non-keepers, changed source bytes, missing disposition, and paths outside vault-inbox stay denied', (t) => {
  const f = fixture(t);
  assert.deepEqual(verifiedKeeperOriginals('bulbasaur-muek49ok', f.root), []);
  const unauthorized = guardShellCommand(`rm '${f.pending}'`, {
    cwd: f.root, home: os.tmpdir(), env: {}, deleteRoots: [],
    deleteFiles: verifiedKeeperOriginals('bulbasaur-muek49ok', f.root),
    pushRepos: [], isBoss: false
  });
  assert.equal(unauthorized.guard, 'delete-outside');
  fs.writeFileSync(f.pending, 'changed bytes');
  assert.deepEqual(verifiedKeeperOriginals('fennekin-muh8hl93', f.root), []);
  fs.writeFileSync(f.pending, 'verified content\n');
  fs.writeFileSync(path.join(f.vault, '.done', entryName), 'verified content\n');
  assert.deepEqual(verifiedKeeperOriginals('fennekin-muh8hl93', f.root), []);
  const outside = path.join(f.root, 'outside.md');
  const verdict = guardShellCommand(`rm '${outside}'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
    pushRepos: [], isBoss: false
  });
  assert.match(verdict.deny, /outside this agent's scratch/);
});

test('the original filing denial reproduces without the verified keeper exception', (t) => {
  const f = fixture(t);
  const verdict = guardShellCommand(`rm '${f.pending}'`, {
    cwd: f.root, home: os.tmpdir(), env: {}, deleteRoots: [], deleteFiles: [],
    pushRepos: [], isBoss: false
  });
  assert.equal(verdict.guard, 'delete-outside');
  assert.match(verdict.deny, /outside this agent's scratch/);
});

test('mv onto a verified .done copy is denied and points to rm retry, preserving .done bytes and disposition', (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.filed);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  assert.deepEqual(protectedFiles, [f.filed]);

  const commands = [
    `mv '${f.pending}' '${f.filed}'`,
    `mv '${f.pending}' '${f.doneDir}/'`,
    `mv '${f.pending}' '${f.doneDir}'`,
    `mv -f '${f.pending}' '${f.filed}'`,
    `mv -t '${f.doneDir}' '${f.pending}'`,
    `mv -t'${f.doneDir}' '${f.pending}'`,
    `mv -ft '${f.doneDir}' '${f.pending}'`,
    `mv -fvt'${f.doneDir}' '${f.pending}'`,
    `mv --target-directory='${f.doneDir}' '${f.pending}'`,
    `mv --target-directory '${f.doneDir}' '${f.pending}'`,
    `mv --suffix=.bak '${f.pending}' '${f.doneDir}'`,
    `mv --suffix '.bak' '${f.pending}' '${f.doneDir}'`,
    `mv --backup=numbered '${f.pending}' '${f.doneDir}'`,
    `mv --update=none '${f.pending}' '${f.doneDir}'`,
    `mv --force --verbose '${f.pending}' '${f.filed}'`,
    `mv -bS ~ '${f.pending}' '${f.doneDir}'`,
    `cd '${f.vault}' && mv '${entryName}' .done/`
  ];
  for (const cmd of commands) {
    const verdict = guardShellCommand(cmd, {
      cwd: f.root, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.ok(verdict.deny, `expected mv overwrite to be denied: ${cmd}`);
    assert.match(verdict.deny, /\brm\b/);
  }
  assert.deepEqual(fs.readFileSync(f.filed), before);
});

test('unresolvable destinations ask for a literal path without rm hint; canonical aliases deny with rm hint', (t) => {
  const f = fixture(t);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  const aliasDone = path.join(f.root, 'alias-done');
  fs.symlinkSync(f.doneDir, aliasDone);

  const unresolvableCases = [
    { cmd: `mv '${entryName}' .done/`, cwd: null },
    { cmd: `cd "$UNKNOWN_DIR" && mv '${entryName}' .done/`, cwd: f.root },
    { cmd: `mv '${f.pending}' "$UNKNOWN_DEST"`, cwd: f.root },
    { cmd: `mv --target-directory="$UNKNOWN_DEST" '${f.pending}'`, cwd: f.root },
    { cmd: `mv -t"$UNKNOWN_DEST" '${f.pending}'`, cwd: f.root },
    { cmd: `mv '${f.pending}' ${f.vault}/.d*`, cwd: f.root },
    { cmd: `mv '${f.vault}'/*.md '${f.doneDir}/'`, cwd: f.root },
    { cmd: `mv "$UNKNOWN_SRC" '${f.doneDir}/'`, cwd: f.root }
  ];
  for (const c of unresolvableCases) {
    const verdict = guardShellCommand(c.cmd, {
      cwd: c.cwd, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.ok(verdict.deny, `expected unresolvable/glob mv to be denied: ${c.cmd}`);
    assert.match(verdict.deny, /literal/i, `expected literal-path request: ${c.cmd}`);
    assert.doesNotMatch(verdict.deny, /\brm\b/, `did not expect rm hint for unresolvable path: ${c.cmd}`);
  }

  const confirmedAliasCases = [
    `mv '${f.pending}' '${aliasDone}/'`,
    `mv '${f.pending}' '${aliasDone}'`,
    `mv '${f.pending}' '${aliasDone}/${entryName}'`,
    `mv '${f.pending}' '${f.vault}/.done/../.done/'`
  ];
  for (const cmd of confirmedAliasCases) {
    const verdict = guardShellCommand(cmd, {
      cwd: f.root, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.ok(verdict.deny, `expected aliased mv overwrite to be denied: ${cmd}`);
    assert.match(verdict.deny, /\brm\b/);
  }
});

test('unclassified or ambiguous mv options fail closed when verified .done copies exist', (t) => {
  const f = fixture(t);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  const badOptionCmds = [
    `mv --target '${f.doneDir}' '${f.pending}'`,
    `mv --target-dir='${f.doneDir}' '${f.pending}'`,
    `mv --tar '${f.doneDir}' '${f.pending}'`,
    `mv --suf '.bak' '${f.pending}' '${f.doneDir}'`,
    `mv --unknown-opt '${f.doneDir}' '${f.pending}'`,
    `mv --unknown-opt=val '${f.pending}' '${f.doneDir}'`,
    `mv --force=yes '${f.pending}' '${f.doneDir}'`,
    `mv --force"$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv "--force$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv --target-directory"$UNKNOWN_OPT" '${f.doneDir}' '${f.pending}'`,
    `mv --backup"$UNKNOWN_OPT"=none '${f.pending}' '${f.doneDir}'`,
    `mv --exchange '${f.filed}' '${path.join(f.root, 'safe-other.md')}'`,
    `mv --"$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv -X '${f.doneDir}' '${f.pending}'`,
    `mv -fX '${f.pending}' '${f.doneDir}'`,
    `mv -f"$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv "-f$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv "-f$UNKNOWN_OPT"t '${f.doneDir}' '${f.pending}'`,
    `mv -"$UNKNOWN_OPT" '${f.pending}' '${f.doneDir}'`,
    `mv '${f.pending}' -t`,
    `mv '${f.pending}' --target-directory`,
    `mv '${f.pending}' --suffix`
  ];
  for (const cmd of badOptionCmds) {
    const verdict = guardShellCommand(cmd, {
      cwd: f.root, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.ok(verdict.deny, `expected ambiguous/unknown option mv to be denied: ${cmd}`);
    assert.match(verdict.deny, /full supported option name/i, `expected full option name guidance: ${cmd}`);
    assert.doesNotMatch(verdict.deny, /\brm\b/, `did not expect rm hint for option rejection: ${cmd}`);
  }

  const ambiguousOperandCmds = [
    `mv "$UNKNOWN_SRC" '${path.join(f.root, 'safe-dir/')}'`,
    `mv * '${path.join(f.root, 'safe-dir/')}'`,
    `mv *.log '${path.join(f.root, 'safe-dir/')}'`,
    `mv ?foo '${path.join(f.root, 'safe-dir/')}'`,
    `mv [a-z] '${path.join(f.root, 'safe-dir/')}'`,
    `mv '${f.pending}' "$UNKNOWN_OPT" '${path.join(f.root, 'safe-dir/')}'`
  ];
  for (const cmd of ambiguousOperandCmds) {
    const verdict = guardShellCommand(cmd, {
      cwd: f.root, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.ok(verdict.deny, `expected ambiguous pre-dashdash operand mv to be denied: ${cmd}`);
    assert.match(verdict.deny, /before "--"/i, `expected end-of-options guidance: ${cmd}`);
    assert.doesNotMatch(verdict.deny, /\brm\b/, `did not expect rm hint for ambiguous operand: ${cmd}`);
  }
});

test('mv accepts source expansions with a provable non-option prefix for an unrelated destination', (t) => {
  const f = fixture(t);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  assert.deepEqual(protectedFiles, [f.filed]);
  const destination = path.join(f.root, 'safe-dir');
  fs.mkdirSync(destination);
  fs.writeFileSync(path.join(f.root, 'a.log'), 'disposable\n');
  const nested = path.join(f.doneDir, 'nested');
  const alias = path.join(f.root, 'alias');
  fs.mkdirSync(nested);
  fs.symlinkSync(nested, alias);

  const check = (cmd) => guardShellCommand(cmd, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [], noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  const sources = ['[abc]*.log', '"./$UNKNOWN_SRC"', `"${f.root}/$UNKNOWN_SRC"`];
  for (const source of sources) {
    const protectedDir = `mv ${source} '${f.doneDir}'`;
    assert.ok(check(protectedDir).deny, protectedDir);
  }
  const safeMoves = sources.map((source) => `mv ${source} '${destination}'`);
  assert.deepEqual(safeMoves.filter((cmd) => check(cmd).deny), []);
  const aliased = `mv [abc]*.log '${alias}/..'`;
  assert.ok(check(aliased).deny, aliased);
});

test('mv checks the protected destination as a file when a source glob could disappear', (t) => {
  const f = fixture(t);
  const cmd = `mv a*.log '${f.pending}' '${f.filed}'`;
  const verdict = guardShellCommand(cmd, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [], noOverwriteFiles: protectedKeeperFiledCopies(f.root),
    pushRepos: [], isBoss: false
  });
  assert.ok(verdict.deny, cmd);
});

test('mv denies expansions with uncertain argv before the end of options', (t) => {
  const f = fixture(t);
  const check = (args) => guardShellCommand(`mv ${args}`, {
    cwd: f.root, home: f.root, env: {},
    deleteRoots: [], deleteFiles: [], noOverwriteFiles: protectedKeeperFiledCopies(f.root),
    pushRepos: [], isBoss: false
  });
  const uncertainSources = [
    './{a,b}', '~root/a', '~+/a', "$'./a'", '$"./a"',
    './$(printf a)', './`printf a`', '"./$@"', '"./$*"',
    '<(printf a)', '>(cat)'
  ];
  for (const src of uncertainSources) {
    assert.match(check(`${src} ./safe-dir`).deny ?? '', /ambiguous mv argument/, src);
  }
  assert.match(check('$HOME/a $HOME/b').deny ?? '', /ambiguous mv argument/);
  assert.equal(check('"$HOME/a" "$HOME/b"').deny, null);
  assert.equal(check('./a ./safe-dir > >(cat)').deny, null);
});

test('mv requires options and the end-of-options marker before operands', (t) => {
  const f = fixture(t);
  const safeDir = path.join(f.root, 'safe-dir');
  fs.mkdirSync(safeDir);
  const check = (args) => guardShellCommand(`mv ${args}`, {
    cwd: f.root, home: f.root, env: {},
    deleteRoots: [], deleteFiles: [], noOverwriteFiles: protectedKeeperFiledCopies(f.root),
    pushRepos: [], isBoss: false
  });
  const source = `'${f.pending}'`;
  const safe = `'${safeDir}'`;
  const filed = `'${f.filed}'`;
  const ambiguous = [
    `${source} -t ${safe} ${filed}`,
    `${source} --target-directory=${safe} ${filed}`,
    `${source} -S .bak ${safe}`,
    `${source} ${safe} -v`,
    `${source} ${safe} --`,
    `-t ${safe} ${source} --`
  ];
  for (const args of ambiguous) {
    assert.match(check(args).deny ?? '', /cannot verify mv option ordering/, args);
  }
  for (const args of [`-t ${safe} ${source}`, `-S .bak -- ${source} ${safe}`, `-- ${source} -v ${safe}`]) {
    assert.equal(check(args).deny, null, args);
  }
});

test('mv consumes short-option arguments before interpreting --, -t, and -T', (t) => {
  const f = fixture(t);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  const safeDir = path.join(f.root, 'safe-dir');
  fs.mkdirSync(safeDir);
  fs.symlinkSync(f.doneDir, path.join(f.root, '--'));
  fs.symlinkSync(f.doneDir, path.join(f.root, '-v'));
  const check = (cmd) => guardShellCommand(cmd, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [], noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  const deniedMoves = [
    `mv -t -- dir '${f.pending}'`,
    `mv -ft -v '${f.pending}'`,
    `mv -bS -- -t '${f.doneDir}' '${f.pending}'`,
    `mv -bS -t '${f.pending}' '${f.doneDir}'`,
    `mv -T '${f.pending}' '${f.filed}'`,
    `mv '${f.pending}' -T '${f.doneDir}'`,
    `mv -bS $UNKNOWN_SUFFIX '${f.pending}' '${safeDir}'`,
    `mv -bS"$UNKNOWN_SUFFIX" '${f.pending}' '${safeDir}'`,
    `mv --suffix *.bak '${f.pending}' '${safeDir}'`,
    `mv "./$UNKNOWN_SRC" -t '${safeDir}' '${f.doneDir}'`
  ];
  const allowedMoves = [
    `mv -bS -- -t '${safeDir}' '${f.pending}'`,
    `mv -bS -t '${f.pending}' '${safeDir}'`,
    `mv -bS "$UNKNOWN_SUFFIX" '${f.pending}' '${safeDir}'`,
    `mv -T '${f.pending}' '${f.doneDir}'`,
    `mv --no-target-directory '${f.pending}' '${f.doneDir}/'`
  ];
  assert.deepEqual({
    unexpectedlyAllowed: deniedMoves.filter((cmd) => !check(cmd).deny),
    unexpectedlyDenied: allowedMoves.filter((cmd) => check(cmd).deny)
  }, { unexpectedlyAllowed: [], unexpectedlyDenied: [] });
});

test('mv of an unfiled entry, outside vault-inbox, or to a known safe destination remains allowed', (t) => {
  const f = fixture(t);
  const protectedFiles = protectedKeeperFiledCopies(f.root);
  const unfiled = path.join(f.vault, '20261202T000000Z-grookey-muh33iy6-new-entry.md');
  fs.writeFileSync(unfiled, 'new entry\n');

  const allowUnfiled = guardShellCommand(`mv '${unfiled}' '${f.doneDir}/'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: verifiedKeeperOriginals('fennekin-muh8hl93', f.root),
    noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  assert.equal(allowUnfiled.deny, null);

  const allowInbox = guardShellCommand(`mv '${path.join(f.root, 'inbox/a.json')}' '${path.join(f.root, 'inbox/.done/')}'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [],
    noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  assert.equal(allowInbox.deny, null);

  const allowSafeDir = guardShellCommand(`mv -- "$UNKNOWN_SRC" '${path.join(f.root, 'safe-dir/')}'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [],
    noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  assert.equal(allowSafeDir.deny, null);

  for (const safeCmd of [
    `mv ${f.root}/"$UNKNOWN_SRC" '${path.join(f.root, 'safe-dir/')}'`,
    `mv '${f.root}'/*.md '${path.join(f.root, 'safe-dir/')}'`,
    `mv -- -f '${path.join(f.root, 'safe-dir/')}'`,
    `mv -- * '${path.join(f.root, 'safe-dir/')}'`,
    `mv -- --exchange '${path.join(f.root, 'safe-dir/')}'`,
    `mv --backup="$UNKNOWN_BACKUP" '${unfiled}' '${path.join(f.root, 'safe-dir/')}'`
  ]) {
    const allowed = guardShellCommand(safeCmd, {
      cwd: f.root, home: os.tmpdir(), env: {},
      deleteRoots: [], deleteFiles: [],
      noOverwriteFiles: protectedFiles,
      pushRepos: [], isBoss: false
    });
    assert.equal(allowed.deny, null, `expected safe move to be allowed: ${safeCmd}`);
  }

  const allowAbsWithNullCwd = guardShellCommand(`mv '${f.pending}' '${path.join(f.root, 'safe-other.md')}'`, {
    cwd: null, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [],
    noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  assert.equal(allowAbsWithNullCwd.deny, null);

  const allowSupportedOptsSafe = guardShellCommand(`mv --backup=numbered --suffix=.bak --force '${unfiled}' '${f.doneDir}/'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [],
    noOverwriteFiles: protectedFiles,
    pushRepos: [], isBoss: false
  });
  assert.equal(allowSupportedOptsSafe.deny, null);

  const allowUnprotectedWithUnknownOpt = guardShellCommand(`mv --unknown-opt '${unfiled}' '${path.join(f.root, 'safe-other.md')}'`, {
    cwd: f.root, home: os.tmpdir(), env: {},
    deleteRoots: [], deleteFiles: [],
    noOverwriteFiles: [],
    pushRepos: [], isBoss: false
  });
  assert.equal(allowUnprotectedWithUnknownOpt.deny, null);
});

test('disposable PreToolUse hook fixture enforces fail-closed mv rules and preserves exact-file rm filing', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-vault-hook-'));
  const hiveRoot = path.join(home, 'hive');
  const vault = path.join(hiveRoot, 'vault-inbox');
  const doneDir = path.join(vault, '.done');
  fs.mkdirSync(doneDir, { recursive: true });
  fs.writeFileSync(path.join(vault, 'KEEPER'), 'fennekin-muh8hl93\n');
  const bytes = Buffer.from('verified content\n');
  const disposition = '\nkeeper: written UI Polish Punch-List ca68bbf\n';
  const pending = path.join(vault, entryName);
  const filed = path.join(doneDir, entryName);
  const unfiled = path.join(vault, '20261202T000000Z-grookey-muh33iy6-new-entry.md');
  fs.writeFileSync(pending, bytes);
  fs.writeFileSync(filed, Buffer.concat([bytes, Buffer.from(disposition)]));
  fs.writeFileSync(unfiled, 'new entry\n');

  const hive = new HiveManager(() => home);
  t.after(async () => {
    try { await hive.flushCommits(); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  await hive.ensureAgent({ id: 'fennekin-muh8hl93', name: 'Fennekin', provider: 'claude', cwd: home });
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (command) => server.handle({
    hook_event_name: 'PreToolUse',
    agent_id: 'fennekin-muh8hl93',
    session_id: 's1',
    cwd: home,
    tool_name: 'Bash',
    tool_input: { command }
  });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  const reason = (r) => (r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '';

  const badOpt = await fire(`mv --target '${doneDir}' '${pending}'`);
  assert.equal(decision(badOpt), 'deny');
  assert.match(reason(badOpt), /full supported option name/i);
  assert.doesNotMatch(reason(badOpt), /\brm\b/);

  const unresolvable = await fire(`mv '${pending}' "$UNKNOWN_DEST"`);
  assert.equal(decision(unresolvable), 'deny');
  assert.match(reason(unresolvable), /literal/i);
  assert.doesNotMatch(reason(unresolvable), /\brm\b/);

  const confirmed = await fire(`mv --target-directory='${doneDir}' '${pending}'`);
  assert.equal(decision(confirmed), 'deny');
  assert.match(reason(confirmed), /\brm\b/);

  const safeMove = await fire(`mv '${unfiled}' '${doneDir}/'`);
  assert.notEqual(decision(safeMove), 'deny');

  const exactRm = await fire(`rm '${pending}'`);
  assert.notEqual(decision(exactRm), 'deny');

  assert.deepEqual(fs.readFileSync(filed), Buffer.concat([bytes, Buffer.from(disposition)]));
});
