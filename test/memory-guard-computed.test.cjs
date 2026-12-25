'use strict';
// A computed word that never spells memory.md is still judged when it is put together from pieces.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { memoryInPlaceEditDeny, memoryCommandRefusal, ansiC } = loadTs('src/main/memoryGuard.ts');

const HIVE = '/home/camper/HarnessAgents/hive';
const denied = (c) => assert.ok(memoryInPlaceEditDeny(c, HIVE), 'should be denied: ' + JSON.stringify(c));
const allowed = (c) => assert.equal(memoryCommandRefusal(c, HIVE), null, 'should be allowed: ' + JSON.stringify(c));

test('a write through a name assembled from variables or substitutions is denied', () => {
  for (const c of [
    'f=mem; g=ory.md; echo x > $f$g',
    'printf x > $(echo m)$(echo emory.md)',
    'echo x > "${f}${g}"',
    'echo x > "$D/$f$g"',
    'printf x > mem$x',
    'printf x > "${f}ory.md"',
    'echo x > "$(echo mem)ory.md"',
    'echo x > `echo m``echo emory.md`',
    'rm $f$g',
    'cp notes.md $(echo mem)$(echo ory.md)',
    'truncate -s 0 "$f.md"',
    'dd of=$f$g',
    'timeout 5 tee $f$g',
    'h=$f$g; echo x > "$h"'
  ]) denied(c);
});

test('an ANSI-C quoted name is read as the text it stands for', () => {
  for (const c of [
    "echo x > $'\\x6demory.md'",
    "echo x > $'mem\\157ry.md'",
    "rm $'\\u006demory.md'",
    "rm $'memory.md\\0.bak'"
  ]) denied(c);
  for (const c of [
    "grep $'\\t' notes.txt > /tmp/out",
    "rm $'old\\tname'; cat memory.md",
    "printf $'\\U7fffffff'; cat memory.md"
  ]) allowed(c);
});

test('an escape that bash wraps to 8 bits or braces cannot hide the name', () => {
  for (const c of [
    "cat memory.md; rm $'\\555emory.md'",
    "cat memory.md; rm $'\\x{6d}emory.md'",
    "cat memory.md; rm $'\\x{ff6d}emory.md'",
    "cat memory.md; rm $'\\x{6d'$'emory.md'"
  ]) denied(c);
});

// The guard judges the decoded text, so any escape read differently from bash is a way past it.
test("$'...' decodes to the ASCII bash makes of it", { skip: process.platform !== 'linux' }, () => {
  const bodies = [];
  const tails = ['', '6', '6d', '6dz', '{6d}', '{6d', '{}', '{ff6d}', '{006d}z', '155', '555', '0155', '{', '}', '@', '?', '\\\\', '\\\\x6d', "\\'", 'm', 'M'];
  for (let code = 32; code < 127; code++) {
    for (const tail of tails) bodies.push('a\\' + String.fromCharCode(code) + tail + '.z');
  }
  // A body bash does not close where it ends here is not one word.
  const words = bodies.filter((b) => /^(?:\\[\s\S]|[^\\'])*$/.test(b));
  const script = words.map((b) => "printf '%s\\0' $'" + b + "'").join('\n');
  const out = execFileSync('bash', ['-s'], { input: script, env: { ...process.env, LC_ALL: 'C.UTF-8' }, maxBuffer: 1 << 24 })
    .toString('latin1').split('\0').slice(0, -1);
  assert.equal(out.length, words.length);
  const ascii = (s) => s.replace(/[^\x00-\x7f]/g, '');
  const differ = words.filter((b, i) => ascii(ansiC(b)) !== ascii(out[i]));
  assert.deepEqual(differ, []);
});

test('decoded text is a quoted word, never shell syntax', () => {
  for (const c of [
    "$'[[' x > memory.md",
    "case x $'in' > memory.md"
  ]) denied(c);
});

test('a lone variable or substitution, or a name that rules memory.md out, still passes', () => {
  for (const c of [
    'rm "$tmp"',
    'echo x > "$out"',
    'echo x > $(mktemp)',
    'cp a.png "$D"',
    'cp a.png "$dir/$f"',
    'mv "${files[@]}" out/',
    'echo x > "$D/$name.json"',
    'echo x > "$D/$a$b.log"',
    'echo x > /tmp/w.$$',
    'sleep $((n + 1)); rm "$tmp"',
    'rm "$a:$b"'
  ]) allowed(c);
});

test('a quoted * or ? in a computed word is literal text, not a wildcard', () => {
  for (const c of [
    'rm "$tmp"; echo "**$title**"',
    'rm "$tmp"; echo "$a?"',
    'gh pr comment 1 --body "**$title**"; rm "$tmp"',
    'gh pr comment 1 --body "$a?"; rm "$tmp"',
    'gh pr comment 1 --body "[m]$x"; rm "$tmp"',
    "gh pr comment 1 --body '*'$title; rm \"$tmp\"",
    'gh pr comment 1 --body \\*$title; rm "$tmp"',
    'cp a.png "**$title**"'
  ]) allowed(c);
});

test('a quoted $* is still a variable', () => {
  denied('echo x > "mem$*"');
});

test('a word echo or printf only prints opens no judging', () => {
  for (const c of [
    'echo "$major.$minor"; git checkout main',
    'echo "$major.$minor"; rm "$tmp"',
    'printf "%s\\n" "$major.$minor"; rm "$tmp"',
    'if true; then echo "$major.$minor"; fi; rm "$tmp"',
    'echo "$major.$minor" >> "$log" || rm "$tmp"',
    'echo "$major.$minor"; git log | head -3; git checkout main'
  ]) allowed(c);
});

test('a word echo prints into another command, or assigns, is still judged', () => {
  for (const c of [
    'rm $(echo mem$x)',
    'rm `echo mem$x`',
    'echo x > $(echo mem$x)',
    'echo mem$x | xargs rm',
    '(echo mem$x) | xargs rm',
    '{ echo $f$g; } | xargs rm',
    'for i in 1; do echo mem$x; done | xargs rm',
    'echo $f$g > >(xargs rm)',
    'printf -v h mem$x; rm "$h"',
    'h=mem$x echo; rm "$tmp"'
  ]) denied(c);
});

test('reading or appending through an assembled name passes', () => {
  for (const c of [
    'cat $f$g',
    'echo x >> $f$g',
    'grep -n x "$D/$f$g" | head -3'
  ]) allowed(c);
});
