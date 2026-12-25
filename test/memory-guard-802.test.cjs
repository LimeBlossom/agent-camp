'use strict';
// Card 802: a command counts as naming memory.md only if bash could reach a file called memory.md
// through it. Seeds are the guard-deny rows from the Camp log on 2026-12-15.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const seeds = require('./fixtures/memory-guard-802-seeds.json');

const { memoryInPlaceEditDeny, memoryCommandRefusal } = loadTs('src/main/memoryGuard.ts');

const denied = (c) => assert.ok(memoryInPlaceEditDeny(c), 'should be denied: ' + JSON.stringify(c));
const allowed = (c) => assert.equal(memoryInPlaceEditDeny(c), null, 'should be allowed: ' + JSON.stringify(c) + ' (' + memoryCommandRefusal(c) + ')');

test('commands denied on 12-15 that never named memory.md pass', () => {
  assert.ok(seeds.notNamingMemory.length >= 27);
  for (const c of seeds.notNamingMemory) allowed(c);
});

test('a bare * or dir/* word is refused only when a command writes through it: bash can expand it to memory.md', () => {
  // Card 672: the first and last lines only read; the middle one removes scratchpad/p/*.
  const [read, remove, list] = seeds.bareWildcard;
  allowed(read);
  denied(remove);
  allowed(list);
});

test('the 12-15 in-place edits of memory.md are still refused', () => {
  assert.equal(seeds.inPlaceEdits.length, 11);
  for (const c of seeds.inPlaceEdits) denied(c);
});

test('an unclosed [ is a literal character, not a pattern that matches memory.md', () => {
  allowed(`sed -i "1068s/['diff'," src/main/harnessFfMerge.ts`);
  allowed('sed -i 1068s/[x/y/ src/main/a.ts');
  allowed('rm -f a[b.txt');
  allowed('cat > out[1.txt');
});

test('quoted words and heredoc bodies are never glob words', () => {
  allowed("cat > test/x.test.cjs <<'EOF'\nconst a = [1, 2, 3];\nrm -rf *\nsed -i s/a/b/ *\nEOF");
  allowed("cat > f.txt <<-EOF\n\t*\n\tEOF\ngit status");
  allowed('rm -rf "*"');
  allowed("sed -i 's/a/b/' 'mem*.ts'");
  allowed('node -e "console.log([1].map(x => x * 2))"');
  allowed('echo \\* > out.txt');
});

test('an unquoted glob or brace that expands to memory.md is still refused', () => {
  for (const c of [
    'sed -i s/a/b/ mem*.md', 'sed -i s/a/b/ m?mory.md', 'sed -i s/a/b/ memory.m[a-e]', 'sed -i s/a/b/ memory.[!x]d',
    'sed -i s/a/b/ memory.[[:lower:]]d', 'sed -i s/a/b/ {memory,x}.md', 'sed -i s/a/b/ /agents/god/*', 'sed -i s/a/b/ agents/*/m*y.md',
    'rm -f *', 'cat > mem*.md',
    "cat <<'EOF' > m*.md\nhi\nEOF"
  ]) denied(c);
});

test('a brace or class that cannot reach memory.md does not name it', () => {
  allowed('rm -f {a,b}.txt');
  allowed('rm -f file[0-9].txt');
  allowed('rm -f memory.m[!d]');
  allowed('rm -f {}');
  allowed('rm -f memory.m[d');
  allowed('rm -f {a}.md');
});

test('lines that literally name memory.md keep their old fate', () => {
  allowed("cat <<'EOF'\nmentions memory.md\nEOF");
  denied('sed -i 1d memory.md');
  denied('echo "unterminated memory.md');
  denied("cat 'memory'.md > x; sed -i 1d memory.md");
  allowed('cat memory.md');
  allowed('echo x >> memory.md');
});
