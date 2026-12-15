'use strict';
// jailArgv gives a minimal /dev, not the host's GPU, input and tty nodes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
for (const f of ['agentJail.ts', 'packageCacheSeed.ts']) {
  test(`${f} does not bind the whole host /dev`, () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', f), 'utf8');
    assert.ok(!/'--dev-bind', '\/dev', '\/dev'/.test(src));
    assert.ok(/'--dev', '\/dev'/.test(src));
  });
}
