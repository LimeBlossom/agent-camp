'use strict';

// redactSecrets hides a secret in every form Camp's text carries, and leaves
// ordinary text readable. All values here are made up.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { redactSecrets } = loadTs('src/main/hiveTypes.ts');

const VALUE = 'fake-value-123';
const SPACED = 'fake words with, spaces';

test('quoted keys: double, single and escaped inside a JSON string', () => {
  assert.equal(redactSecrets(`{"password": "${VALUE}"}`), '{"password": "[redacted]"}');
  assert.equal(redactSecrets(`{"api_key":"${VALUE}"}`), '{"api_key":"[redacted]"}');
  assert.equal(redactSecrets(`{'token': '${VALUE}'}`), "{'token': '[redacted]'}");
  assert.equal(redactSecrets(String.raw`{"body":"{\"password\": \"fake words here\"}"}`),
    String.raw`{"body":"{\"password\": \"[redacted]\"}"}`);
});

test('quoted values with spaces are hidden up to the closing quote', () => {
  assert.equal(redactSecrets(`password="${SPACED}" next`), 'password="[redacted]" next');
  assert.equal(redactSecrets(`AWS_SECRET_ACCESS_KEY: '${SPACED}' next`), "AWS_SECRET_ACCESS_KEY: '[redacted]' next");
});

test('a value holding an escaped quote is hidden whole, at every nesting depth', () => {
  let text = JSON.stringify({ password: 'fake " quoted \\ tail\\', keep: 'kept' });
  let want = JSON.stringify({ password: '[redacted]', keep: 'kept' });
  for (let depth = 0; depth < 3; depth++) {
    assert.equal(redactSecrets(text), want, `depth ${depth}`);
    text = JSON.stringify({ body: text });
    want = JSON.stringify({ body: want });
  }
});

test('the JSON still parses after redaction', () => {
  const text = JSON.stringify({
    client_secret: SPACED,
    note: `run with token="${SPACED}" today`,
    body: JSON.stringify({ auth_token: VALUE }),
  });
  assert.deepEqual(JSON.parse(redactSecrets(text)), {
    client_secret: '[redacted]',
    note: 'run with token="[redacted]" today',
    body: '{"auth_token":"[redacted]"}',
  });
});

test('a quote cut off by the end of a line hides the rest of that line only', () => {
  assert.equal(redactSecrets(`password="${SPACED}\nnext line`), 'password="[redacted]\nnext line');
});

test('unquoted values keep their label and are hidden past a comma and at any length', () => {
  assert.equal(redactSecrets(`password: ${VALUE}`), 'password: [redacted]');
  assert.equal(redactSecrets('aws_secret=fakepart1,fakepart2'), 'aws_secret=[redacted]');
  assert.equal(redactSecrets('pwd=abc12'), 'pwd=[redacted]');
  assert.equal(redactSecrets('{password=fake1,fake2}, next'), '{password=[redacted]}, next');
});

test('text that only mentions the word keeps its meaning', () => {
  for (const text of [
    'token count: 1200000',
    'see the "password reset page" for help',
    '{"token": 1200000, "secret": null}',
    '{"password": "", "token": null}',
    '{"token_count": "1200000"}',
  ]) assert.equal(redactSecrets(text), text);
});

test('a quote that closes a mention does not start a value', () => {
  for (const text of [
    'grep -n "api_key=" src/config.ts',
    "grep 'password=' src/config.ts",
    'print("token: ", value)',
    'say("Enter your password: " + name)',
    'export HINT="api_key="$OTHER_NAME',
    '{"label":"password:"}',
    '{"label":"password:", "next": "plain words"}',
    JSON.stringify({ cmd: 'grep "api_key=" src/config.ts' }),
    JSON.stringify({ cmd: 'echo "password:"' }),
  ]) assert.equal(redactSecrets(text), text);
  assert.equal(
    redactSecrets(`grep "token=" f; password="${SPACED}"`),
    'grep "token=" f; password="[redacted]"'
  );
  // A stray earlier quote must not leave a real value in the clear.
  assert.equal(redactSecrets(`5" pipe, password="${SPACED}"`), '5" pipe, password="[redacted]"');
  assert.equal(redactSecrets(`Lime's password='${SPACED}'`), "Lime's password='[redacted]'");
});

// [text, the made-up secrets in it]
const HIDDEN = [
  ['{"password": "fakehunter2x"}', 'fakehunter2x'],
  ['{"api_key":"fakeabc123"}', 'fakeabc123'],
  ['password="fake horse battery"', 'horse', 'battery'],
  ["password='fake horse battery'", 'horse', 'battery'],
  [String.raw`{"body":"password=\"fake horse battery\""}`, 'horse', 'battery'],
  ['password=fake,horse9999', 'horse9999'],
  [String.raw`{"body":"password=fake,horse9999"}`, 'horse9999'],
  ['password==fakevalue', 'fakevalue'],
  ['pass it as password=!@#$%^', '!@#$%^'],
  ['password=12345678', '12345678'],
  ['secret: q', 'secret: q'],
  ['credentials=fakecred1', 'fakecred1'],
  ['access_key: fakekey1', 'fakekey1'],
  ['SECRET_KEY=fakekey2', 'fakekey2'],
  ['ACCESS_KEY_SECRET=fakekey3 run', 'fakekey3'],
  ['password.value=fakevalue4', 'fakevalue4'],
  ['Unity -licensingToken=fakeunity5 -batchmode', 'fakeunity5'],
  ['tool -licensingToken fakeunity6', 'fakeunity6'],
  ['curl --api-key fakeflag7 x', 'fakeflag7'],
  ['tool --credentials fakecreds16', 'fakecreds16'],
  ['curl --token "fake flag eight" x', 'eight'],
  [String.raw`{"cmd":"run --password \"fake flag nine\" now"}`, 'nine'],
  ['Authorization: Bearer fk1', 'fk1'],
  ['Authorization: Basic ZmFrZTpwYXNz', 'ZmFrZTpwYXNz'],
  ['Authorization: token fakeauth10', 'fakeauth10'],
  ['Proxy-Authorization: fakeraw11', 'fakeraw11'],
  ['{"Authorization":"Bearer fakejson12"}', 'fakejson12'],
  [String.raw`{"body":"{\"authorization\": \"Basic ZmFrZTpwYXNz\"}"}`, 'ZmFrZTpwYXNz'],
  ['sent Bearer fake13 to the host', 'fake13'],
  ['header was Basic ZmFrZTpwYXNz', 'ZmFrZTpwYXNz'],
  ['git clone https://user:fakeurl14@example.com/o/r.git', 'fakeurl14'],
  ['redis://:fakeurl15@localhost:6379', 'fakeurl15'],
  ['echo ASIAABCDEFGHIJKLMNOP', 'ASIAABCDEFGHIJKLMNOP'],
  ['echo sk-fake1234', 'sk-fake1234'],
  [String.raw`{"body":"line\nghp_fake12345678"}`, 'ghp_fake12345678'],
  ['echo xoxb-fake1234', 'xoxb-fake1234'],
  ['echo eyJh.eyJz.c2ln', 'eyJh.eyJz.c2ln'],
  // A literal or a number only excuses a value that is nothing else.
  ['password=none-fakevalue16', 'fakevalue16'],
  ['password=true-fakevalue17', 'fakevalue17'],
  ['token=1234,fakevalue18', 'fakevalue18'],
  ['Authorization: Digest username="fake", nonce="fake19", response="fakevalue20"', 'fake19', 'fakevalue20'],
  [String.raw`{"authorization":"Digest username=\"fake\", response=\"fakevalue21\""}`, 'fakevalue21'],
  ['tool --secret-key fakeabc22', 'fakeabc22'],
  ['tool --token-value fakeabc23', 'fakeabc23'],
  ['tool --secretKey fakeabc24', 'fakeabc24'],
  ["password=fake'tail9925", 'tail9925'],
  ["--password fake'tail9926", 'tail9926'],
  ['--password fake&tail9927', 'tail9927'],
  ['password.value: fakevalue28', 'fakevalue28'],
  ['{"token.value": "fakeabc29"}', 'fakeabc29'],
  ['password=none.fakevalue30', 'fakevalue30'],
  ['password=true!fakevalue31', 'fakevalue31'],
  ['token=1234.fakevalue32', 'fakevalue32'],
  ['token=1234;fakevalue33', 'fakevalue33'],
  ['\x1b[32mghp_fakefakefake1234567890', 'ghp_fakefakefake1234567890'],
  ['q%3Dghp_fakefakefake1234567890', 'ghp_fakefakefake1234567890'],
  ['key_xoxb-fake123456', 'xoxb-fake123456'],
  ['\x1b[32msk-proj-fake1234fake5678ab', 'fake1234fake5678ab'],
  ['q%3Dsk-fake1234fake5678ab', 'fake1234fake5678ab'],
  ['DB_PWD=/fakeSecret34', 'fakeSecret34'],
  ['MYPWD=/fakeSecret35', 'fakeSecret35'],
  ['sent Bearer token-fake36', 'fake36'],
  ['sent Bearer auth.fake37', 'fake37'],
  ['password=fake&tail9938', 'tail9938'],
  ['tool --token.value fakevalue39', 'fakevalue39'],
  ['Bearer fake,tail9940', 'tail9940'],
  // All digits under a singular credential key.
  ['auth_token=48392011', '48392011'],
  ['bot_token=4839201177', '4839201177'],
  ['{"token": "4839201177"}', '4839201177'],
  ['GET /x?token=4839201177&x=1', '4839201177'],
  ['TOKEN=4839201177', '4839201177'],
];

const KEPT = [
  'GET /x?token=[redacted]&page=2',
  'OLDPWD=/home/someone/project',
  'see token.ts:42 and secrets.json: the list',
  "run('token=null')",
  'password=none.',
  'send a Bearer token.',
  'card task-camp-redaction-misses-json-secrets is done',
  'password reset page',
  'the password reset page is down',
  'tokens: 1200000',
  'max_tokens: 5',
  '{"max_tokens": 4096, "input_tokens": "1,200"}',
  'usage tokens=12.5k, cost=3',
  'max_tokens=100}',
  'merged 670340e6b7 as efe83196f24f63a93bb6c257451d44ce9cdde216',
  'card task-20261228060410-537 is done',
  'curl --max-tokens 100 x',
  'tool --token-limit 5 x',
  'tool --no-credential-check foo x',
  'send a Bearer token in the header',
  'Basic usage of the tool',
  'if (token === undefined) return;',
  'PWD=/home/someone/project',
  'see https://example.com:8080/docs@v2',
  'at src/main/token.ts:42',
  'token=null, password=undefined; secret=false',
  'tokens=1200,max=5',
  '{"max_tokens":1200,"cache":3}',
  'max_tokens=100',
  'tokens: 1,200',
  '{"token_count": 45}',
  '{"token_count": "45"}',
  '{"max_tokens": 4096}',
  'net tokens=12.5k',
  'max_token=100 tokenLimit=5000 TOKEN_BUDGET=900',
];

test('every secret form is hidden', () => {
  for (const [text, ...secrets] of HIDDEN) {
    const out = redactSecrets(text);
    assert.match(out, /\[redacted\]/, text);
    for (const secret of secrets) assert.ok(!out.includes(secret), `${text} -> ${out}`);
    assert.equal(redactSecrets(out), out, `twice: ${text}`);
  }
});

test('a Digest header is hidden without breaking the JSON around it', () => {
  const header = 'Digest username="fake", uri=/x, response="fakevalue22"';
  const text = JSON.stringify({ authorization: header, keep: 'kept' });
  assert.deepEqual(JSON.parse(redactSecrets(text)), { authorization: 'Digest [redacted]', keep: 'kept' });
});

test('ordinary text is not hidden', () => {
  for (const text of KEPT) assert.equal(redactSecrets(text), text);
});

test('every caller uses the one redactSecrets', () => {
  const shared = loadTs('src/shared/redactSecrets.ts').redactSecrets;
  for (const file of ['src/main/hiveTypes.ts', 'src/main/snipContext.ts']) {
    assert.equal(loadTs(file).redactSecrets, shared, file);
  }
  const src = path.join(__dirname, '..', 'src');
  const copies = fs.readdirSync(src, { recursive: true })
    .filter((f) => /\.tsx?$/.test(f) && f !== path.join('shared', 'redactSecrets.ts'))
    .filter((f) => /function redactSecrets\b|SECRET_(PATTERNS|WORD|ASSIGNMENT)\b/.test(fs.readFileSync(path.join(src, f), 'utf8')));
  assert.deepEqual(copies, []);
});

test('a very long line finishes quickly', () => {
  const lines = [
    'a-'.repeat(200000),
    'password="' + '\\'.repeat(400000),
    'token' + '\\'.repeat(400000),
    'password="abc '.repeat(30000),
    'token: \\"ab\\" '.repeat(30000),
    'grep "token=" '.repeat(30000),
    'token'.repeat(80000),
    '--a'.repeat(100000),
    'a-'.repeat(100000) + '://',
    'token' + ' '.repeat(200000),
    'authorization:' + ' '.repeat(200000),
    'Bearer '.repeat(50000),
  ];
  const started = process.hrtime.bigint();
  for (const line of lines) redactSecrets(line);
  // Linear work takes milliseconds here; the old prefix backtracking took minutes.
  assert.ok(Number(process.hrtime.bigint() - started) / 1e9 < 10);
});