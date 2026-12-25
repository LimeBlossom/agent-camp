'use strict';
// Card lokveg: memoryGuard fails closed. A command naming memory.md passes only when it lexes into
// allowlisted simple commands; every bypass found on lokveg and lowtv6 is refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { memoryInPlaceEditDeny, memoryCommandRefusal, MEMORY_EDIT_DENY } = loadTs('src/main/memoryGuard.ts');

const denied = (c) => assert.ok(memoryInPlaceEditDeny(c), 'should be denied: ' + JSON.stringify(c));
const allowed = (c) => assert.equal(memoryInPlaceEditDeny(c), null, 'should be allowed: ' + JSON.stringify(c) + ' (' + memoryCommandRefusal(c) + ')');

test('a quoted heredoc is data for cat: only the command that prints it is judged (card 672)', () => {
  for (const c of [
    'cat <<\\EOF\n$(sed -i 1d memory.md)\nEOF',
    'cat <<-\\EOF\n\t$(sed -i 1d memory.md)\n\tEOF',
    "cat <<'EOF'\nonly mentions memory.md\nEOF"
  ]) allowed(c);
});

test('a substitution in an unquoted heredoc body runs, so it is judged', () => {
  for (const c of [
    'cat <<EOF\n$(\nsed -i s/a/b/ memory.md\n)\nEOF',
    'cat <<EOF\n`\nsed -i s/a/b/ memory.md\n`\nEOF',
    'cat <<< "x" >> memory.md'
  ]) denied(c);
});

test('env -S / --split-string, wrappers, eval, source, nested shells, xargs and find -exec are denied', () => {
  for (const c of [
    'env -S "sed -i s/a/b/ memory.md"',
    "env -S'sed -i s/a/b/ memory.md'",
    'env --split-string="sed -i s/a/b/ memory.md"',
    'env -S "cat memory.md"',
    'sudo -u bob sed -i s/a/b/ memory.md',
    'sudo -u bob cat memory.md',
    'nohup cat memory.md',
    "eval 'cat memory.md'",
    'source memory.md',
    '. memory.md',
    "bash -c 'sed -i 1d memory.md'",
    "sh -c 'cat memory.md'",
    'echo memory.md | xargs sed -i 1d',
    "find . -name memory.md -exec sed -i 1d {} +",
    'awk 1 memory.md',
    'perl -pi -e s/a/b/ memory.md',
    'truncate -s 0 memory.md',
    'tee memory.md < x',
    'cp /tmp/x memory.md',
    'mv /tmp/x memory.md',
    'git checkout -- memory.md',
    'python3 trim.py memory.md'
  ]) denied(c);
});

test('substitutions, computed names and unreadable lines are denied', () => {
  for (const c of [
    'echo "$(sed -i 1d memory.md)"',
    'echo `sed -i 1d memory.md`',
    'cat <(sed -i 1d memory.md)',
    'f=memory.md; $EDITOR $f',
    'f=memory.md; echo x > $f',
    'cat memory.md > memory.md',
    'grep x memory.md >| memory.md',
    'cat memory.md &> memory.md',
    'echo x > ./memory.md',
    'printf x > mem*.md',
    "cat 'memory.md",
    'cat memory.md\\',
    "sed -n 'w /tmp/x' memory.md",
    "sed -n '1w memory.md' notes.md",
    "sed -n 's/a/b/w memory.md' notes.md",
    "sed -n '1e rm x' memory.md",
    'sed -n -f script.sed memory.md',
    'sed -ni 1p memory.md',
    'sed --in-place -n 1p memory.md',
    'sed 1p memory.md',
    'jq -i . memory.md',
    'sort -o memory.md memory.md'
  ]) denied(c);
});

test('memory.md named through quotes, escapes, globs or braces still counts', () => {
  for (const c of [
    "sed -i 1d 'memory'.md",
    'sed -i 1d memor\\y.md',
    'sed -i 1d memory.m?',
    'sed -i 1d mem*.md',
    'sed -i 1d memory.{md,txt}',
    'sed -i 1d memor[y].md'
  ]) denied(c);
});

test('allowlisted reads and appends pass', () => {
  for (const c of [
    'cat memory.md',
    'cat /home/x/agents/a/memory.md',
    'head -n 20 memory.md',
    'tail -5 memory.md',
    'grep -n "open thread" memory.md',
    'wc -c memory.md',
    "sed -n '1,20p' memory.md",
    "sed -n -e '/^- /p' -e '$=' memory.md",
    "jq -r . memory.md",
    'echo "- 12-15 note" >> memory.md',
    "printf '%s\\n' x >> memory.md",
    'hive-archive --move "old line" memory.md',
    'hive-send --check-memory /a/memory.md',
    'hive-send boss inform x "truncate -s 0 memory.md was the bug"',
    'cd /a && cat memory.md | grep x | wc -l',
    'grep x memory.md 2>/dev/null || true',
    'grep x memory.md > /tmp/out.txt',
    'wc -c memory.md # check size',
    'git diff -- memory.md',
    "git commit -m 'trim memory.md'",
    '/usr/bin/cat memory.md'
  ]) allowed(c);
});

test('commands that do not name memory.md are left alone', () => {
  for (const c of ['sed -i 1d notes.md', 'cat <<EOF > x\n$(date)\nEOF', 'sudo -u bob ls', 'echo x > memory-archive.md']) allowed(c);
});

test('round 4: options outside a command allowlist are refused (sed -ne w, git --output, rg --pre)', () => {
  for (const c of [
    "sed -ne '1w memory.md' memory.md",
    "sed -n -e '1w /tmp/x' memory.md",
    "sed -nE '1w memory.md' memory.md",
    "sed -n '1w memory.md' memory.md",
    'git diff --output=memory.md',
    'git log --output memory.md -- memory.md',
    'git show -O/tmp/order HEAD:memory.md',
    'git -c core.pager=sh log memory.md',
    'git grep -O x memory.md',
    'rg --pre sh x memory.md',
    'rg --pre=sh x memory.md',
    'rg --pre-glob "*" --pre sh x memory.md',
    'rg -z x memory.md',
    'sort -o memory.md memory.md',
    'sort --compress-program=sh memory.md',
    'GIT_EXTERNAL_DIFF=sh git diff memory.md',
    'RIPGREP_CONFIG_PATH=/tmp/rc rg x memory.md',
    'sed -n "$X" memory.md',
    'sed -n -e p $OPT memory.md',
    'rg x $FLAGS memory.md',
    'git diff $OPT memory.md',
    'sed -s -n p memory.md'
  ]) denied(c);
});

test('round 4: an unknown option is refused for every allowlisted command', () => {
  for (const c of [
    'cat --bogus memory.md', 'cat -X memory.md', 'head -x memory.md', 'tail --bogus memory.md', 'grep --bogus x memory.md',
    'egrep -Q x memory.md', 'rg --bogus x memory.md', 'wc -q memory.md', 'sed -n --bogus p memory.md', 'jq --bogus . memory.md',
    'jq -i . memory.md', 'sort --bogus memory.md', 'cut --bogus memory.md', 'tr -X a b memory.md', 'ls --bogus memory.md',
    'stat --bogus memory.md', 'file -C memory.md', 'du --bogus memory.md', 'diff --bogus a memory.md', 'cmp -X a memory.md',
    'md5sum --bogus memory.md', 'basename --bogus memory.md', 'dirname -X memory.md', 'realpath -X memory.md',
    'readlink -X memory.md', 'date -s now memory.md', 'cd -X memory.md', 'nl -X memory.md', 'git --bogus status memory.md',
    'git status --bogus memory.md', 'git diff --bogus memory.md', 'git log --bogus memory.md', 'git show --bogus memory.md',
    'git add --bogus memory.md', 'git commit --bogus memory.md', 'git ls-files --bogus memory.md', 'git blame --bogus memory.md',
    'git grep --bogus x memory.md', 'git rev-parse --bogus memory.md', 'git checkout memory.md'
  ]) denied(c);
});

test('round 4: allowlisted options still pass', () => {
  for (const c of [
    "sed -ne '1,5p' memory.md",
    "sed -nE -e '/^- /p' memory.md",
    "sed --quiet --expression='$=' memory.md",
    'head -20 memory.md', 'tail -n +5 memory.md', 'tail -n5 memory.md',
    'grep -nE "a|b" memory.md', 'grep -c -e x -e y memory.md', 'grep -A2 -i x memory.md', 'grep --color=never x memory.md',
    'rg -n --no-heading x memory.md', 'rg -g "*.md" x agents/a/memory.md',
    'wc -lc memory.md', 'cat -n memory.md', 'jq -r --arg k v ".[$k]" memory.md', 'sort -u -k2 memory.md',
    'git -C /repo status --short memory.md', 'git log --oneline -5 -- memory.md', 'git log -n 3 --format=%h memory.md',
    'git show --stat HEAD -- memory.md', 'git diff --cached --stat memory.md', 'git add -A memory.md',
    'git commit -qm "trim memory.md"', 'git diff -- -weird memory.md',
    'wc -l */memory.md', 'grep x agents/*/memory.md', 'ls -la memory.md', 'stat -c %s memory.md'
  ]) allowed(c);
});

test('the deny message names the Edit tool and hive-archive', () => {
  assert.ok(memoryInPlaceEditDeny('sed -i 1d memory.md').startsWith(MEMORY_EDIT_DENY));
  assert.match(MEMORY_EDIT_DENY, /Edit/);
  assert.match(MEMORY_EDIT_DENY, /hive-archive --move/);
});
