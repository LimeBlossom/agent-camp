'use strict';
// Card 672: the guard judges only the simple commands that could reach a memory.md, and names the refused part.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const { memoryInPlaceEditDeny, memoryCommandRefusal, MEMORY_EDIT_DENY } = loadTs('src/main/memoryGuard.ts');

const HIVE = '/home/camper/HarnessAgents/hive';
const denied = (c, root = HIVE) => assert.ok(memoryInPlaceEditDeny(c, root), 'should be denied: ' + JSON.stringify(c));
const allowed = (c, root = HIVE) => assert.equal(memoryCommandRefusal(c, root), null, 'should be allowed: ' + JSON.stringify(c));

test('the three read-only lines of 12-23 that never name memory.md pass', () => {
  for (const c of [
    'cd /h/hive; for f in .running/*; do echo "== $f"; head -c 300 "$f"; echo; done',
    'cd /h/hive; grep -l "needs_boss" agents/*/outbox/*.json 2>/dev/null | head; ls -d agents/*/',
    'grep -n "def felt" $(find /h/repo -name feltlib.py -not -path "./node_modules/*" | head -1)'
  ]) allowed(c);
});

test('a read or append of memory.md passes beside unrelated commands that do not name it', () => {
  for (const c of [
    'cat memory.md && python3 fix.py',
    'for f in "$D"/*/*; do stat -c %s "$f"; done; jq ".tasks[0].id" /h/hive/tasks.json',
    'case "$k" in a) echo 1;; *) echo 2;; esac; stat -c %s shots/*',
    'f=$(find /h/repo -name "*.ts" | head -1); git -C /h/repo log --oneline -3; sed -n 1,9p "$f"; grep -n x src/*.ts',
    'mkdir -p out && cp a.png out/ && rm -f out/old.png; tail -5 memory.md',
    "python3 - <<'EOF'\nopen('/tmp/x','w').write('y')\nEOF\ncat memory.md",
    'cd /repo; sed -i 1d notes.txt; grep -n x memory.md',
    'x="$(cat memory.md)"; echo "$x" | wc -c',
    'sleep 2; pgrep -af node; which jq; node --test test/a.test.cjs > /tmp/out.log; cat memory.md',
    'git -C /repo log --oneline -1 $(git -C /repo merge-base main HEAD)..HEAD; cat memory.md',
    'cat memory.md; git branch -a --contains abc; git rev-list --count a..b; git worktree list',
    'if [ -f memory.md ]; then wc -c memory.md; fi',
    '[[ -f memory.md && -s memory.md ]] && cat memory.md',
    'case "$x" in *) echo other;; a*|b?) head -3 memory.md;; esac',
    'for d in agents/*/; do [ -f "$d/memory.md" ] && wc -c "$d/memory.md"; done',
    'find agents -name memory.md -exec grep -l x {} + ; ls -p agents/*/',
    'ls */*.md | xargs grep -l x',
    'timeout 10 grep -rl x agents/*/',
    'N=3; sed -n "1,${N}p" agents/*/*.md | sort | uniq -c',
    'echo "- note $(date +%H:%M) CST" >> memory.md',
    'git commit -F - <<EOF\nabout memory.md\nEOF',
    'cat >> /tmp/notes.txt <<EOF\nmemory.md guard\nEOF',
    'rm "$tmp"; echo done',
    'n=$(( $(wc -l < memory.md) + 1 )); echo "$n"',
    'echo "$((RANDOM % 6))" >> memory.md'
  ]) allowed(c);
});

test('edit-shaped lines still refuse', () => {
  for (const c of [
    "cat > memory.md <<'EOF'\nx\nEOF",
    'cat >> memory.md <<EOF\nx\nEOF',
    "python3 - <<'EOF'\nopen('/h/agents/a/memory.md','w').write('')\nEOF",
    "sed -i '1d' memory.md",
    'cat x > memory.md',
    'echo x > "$AGENT_DIR/memory.md"',
    'f=memory.md; sed -i 1d "$f"',
    'export F=/h/agents/a/memory.md',
    'f=$(echo memory.md); truncate -s 0 $f',
    'sed -i 1d $(ls memory.md)',
    'cat `rm memory.md`',
    'diff <(rm memory.md) x',
    'cat <<EOF\n$(rm memory.md)\nEOF',
    'cat memory.md; echo x > "$f"',
    'echo memory.md | xargs sed -i 1d',
    'echo memory.md | while read f; do rm "$f"; done',
    "echo 'sed -i 1d memory.md' | bash",
    'echo "open(1)" | python3; cat memory.md',
    'cat memory.md; eval "$cmd"',
    'find . -name "*.md" -delete; cat memory.md',
    'sed -i 1d $(find . -name "*.md" | head -1)',
    'for f in $(find agents -name "*.md"); do sed -i 1d "$f"; done',
    'sudo git checkout .; cat memory.md',
    'env A=1 git reset --hard; cat memory.md',
    'timeout 5 git stash; cat memory.md',
    'patch -p1 < x.diff; cat memory.md',
    'f() { sed -i 1d "$1"; }; f memory.md',
    'echo ${x:-\x60rm memory.md\x60}',
    'echo "${x:-$(rm memory.md)}"',
    'echo x 1<> memory.md',
    'echo "$((1 + $(rm memory.md; echo 1)))"',
    'case x in\n x) : ;;\n *) truncate -s0 memory.md\n esac',
    'find agents -name memory.md -exec sed -i 1d {} +',
    'GIT_EXTERNAL_DIFF=sh git diff memory.md',
    'git log -1; rm -f agents/a/memory.md'
  ]) denied(c);
});

test('a write through a glob or variable that reaches memory.md is refused', () => {
  for (const c of [
    'rm -f *',
    'sed -i 1d agents/*/*.md',
    'for f in agents/*/*; do sed -i 1d "$f"; done',
    'for f in .running/*; do echo x > "$f"; done',
    'ls */*.md; mv "$f" /tmp/',
    'truncate -s 0 */memory.??',
    'tee mem*.md < x',
    'sed -i 1d $(find . -name "*.md" | head -1) */x',
    'cp /tmp/x */*',
    'dd if=/dev/null of="$f"; ls */*',
    'perl -i -pe s/a// agents/{a,b}/memory.{md,txt}',
    '((n++)); rm *'
  ]) denied(c);
});

test('a glob whose extension rules memory.md out passes, even for a write', () => {
  for (const c of [
    'rm -f review-videos/*/*.png',
    'grep -h x /h/.claude/projects/*bulbasaur*/*.jsonl | head',
    'for f in "$D"/*/*.json; do jq .id "$f"; done',
    'rm "$D/out.json"; cat memory.md',
    'cat memory.md > "$D/copy.txt"'
  ]) allowed(c);
});

test('the refusal names the refused part', () => {
  const why = memoryInPlaceEditDeny('cat memory.md && sed -i 1d memory.md', HIVE);
  assert.ok(why.startsWith(MEMORY_EDIT_DENY), why);
  assert.match(why.slice(MEMORY_EDIT_DENY.length), /sed option -i .*sed -i 1d memory\.md/);
  assert.match(memoryInPlaceEditDeny('cat memory.md; rm -rf *', HIVE), /rm is not a read-only command.*rm -rf \*/);
});

/** A hive reached by two spellings, as /home/.../HarnessAgents links to /media/.../HarnessAgents. */
function twoSpellings(t) {
  const base = makeTempDir(t, 'mg672-');
  const real = path.join(base, 'media', 'HarnessAgents');
  fs.mkdirSync(path.join(real, 'hive', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(base, 'repo'));
  fs.symlinkSync(real, path.join(base, 'link'));
  return { base, real: path.join(real, 'hive'), link: path.join(base, 'link', 'hive'), repo: path.join(base, 'repo') };
}

test('a rewriting git command in a memory.md line runs only with a literal -C outside the hive', (t) => {
  const h = twoSpellings(t);
  for (const sub of ['checkout .', 'restore x', 'reset --hard', 'rebase main', 'stash', 'pull', 'merge x', 'clean -fdx', 'switch main', 'revert HEAD', 'rm -r agents']) {
    for (const root of [h.real, h.link]) {
      allowed('git -C ' + h.repo + ' ' + sub + ' && cat memory.md', root);
      allowed('cd ' + h.link + '; git -C ' + h.repo + ' ' + sub + '; cat memory.md', root);
      for (const c of [
        'git ' + sub + ' && cat memory.md',
        'cd ' + h.link + ' && git ' + sub + ' && cat agents/a/memory.md',
        'cd ' + h.real + ' && git ' + sub + ' && cat agents/a/memory.md',
        'git -C ' + h.real + ' ' + sub + ' && cat memory.md',
        'git -C ' + h.link + '/agents ' + sub + ' && cat memory.md',
        'git -C ' + h.repo + '/../link/hive ' + sub + ' && cat memory.md',
        'git -C ' + h.repo + ' -C ' + h.real + ' ' + sub + ' && cat memory.md',
        'git -C . ' + sub + ' && cat memory.md',
        'git -C "$R" ' + sub + ' && cat memory.md'
      ]) denied(c, root);
    }
  }
  denied('git -C ' + h.repo + ' diff --output=' + h.real + '/agents/a/memory.md', h.real);
  denied('git -C ' + h.repo + ' checkout . && cat memory.md', undefined);
});

test('the 158 lines denied on 12-21: reads and appends pass, edits are refused and name the part', () => {
  const rows = require('./fixtures/memory-guard-672-rows.json');
  assert.equal(rows.length, 158);
  for (const r of rows) {
    if (r.pass) allowed(r.command);
    else assert.match(memoryInPlaceEditDeny(r.command, HIVE) ?? '', / Refused: ./, r.command);
  }
});

test('[[, ]] and case change how the line reads only where bash reads them as syntax', () => {
  for (const c of [
    "grep -F '[[' notes.txt > memory.md",
    "echo '[[' | sed -i 1d memory.md",
    'echo [[ | sed -i 1d memory.md',
    'grep -c [[ memory.md > memory.md',
    '"[[" a > memory.md',
    "[[ -n ']]' ]] && echo x > memory.md",
    "'case' x in; sed -i 1d memory.md",
    'case x "in"; sed -i 1d memory.md'
  ]) denied(c);
  for (const c of [
    '[[ a > b ]] && cat memory.md',
    'if ! [[ -s memory.md && x > y ]]; then cat memory.md; fi',
    "[[ $x == ']]' || $y < z ]] && head -3 memory.md",
    "grep -F '[[' memory.md | head"
  ]) allowed(c);
});

test('a find -name narrows what find hands over, never the words the line spells out', () => {
  for (const c of [
    "find . -name '*.png' -exec sed -i 1d memory.md \\;",
    "find . -name '*.png' -fprint memory.md",
    "find . -name '*.png' -fprintf \"$OUT\" x; cat memory.md",
    "find agents -delete -name '*.png'; cat memory.md",
    "find agents -exec rm {} + -name '*.png'; cat memory.md",
    'find . -name "$P" -delete; cat memory.md',
    "find . -name '*.png' , -delete; cat memory.md",
    "find . -name '*.png' -exec git reset --hard \\; ; cat memory.md",
    "find . -name '*.png' -exec bash -c 'sed -i 1d memory.md' \\;",
    "find . -name '*.png' -exec cp {} memory.md \\;"
  ]) denied(c);
  for (const c of [
    "find out -name '*.png' -delete; cat memory.md",
    "find out -name '*.png' -exec rm -f {} + ; cat memory.md",
    "find out -name '*.tmp' -exec mv {} {}.bak \\; ; cat memory.md",
    "find out -name '*.png' -fprint list.txt; cat memory.md",
    'find agents -name memory.md -exec cat {} \\; -exec echo {} \\;'
  ]) allowed(c);
});

test('a program behind a wrapper is judged as if it ran, whatever options the wrapper takes', () => {
  for (const w of ['env -C ' + HIVE, 'timeout --signal KILL 5', 'timeout -k 1 --signal=KILL 5', 'exec', 'exec -a x',
    'flock /tmp/l', 'flock -w 5 /tmp/l', 'ionice -c 3', 'time -p', 'chrt -i 0', 'taskset -c 1', 'builtin command', 'coproc',
    'env GIT_WORK_TREE=' + HIVE]) {
    denied(w + ' git checkout .; cat memory.md');
  }
  for (const c of [
    'env GIT_WORK_TREE=' + HIVE + ' git -C /tmp checkout .; cat memory.md',
    'builtin eval "$x"; cat memory.md',
    'command eval "$x"; cat memory.md',
    'builtin source x.sh; cat memory.md',
    'builtin . x.sh; cat memory.md',
    "env -S 'git reset --hard'; cat memory.md",
    "flock /tmp/l -c 'git reset --hard'; cat memory.md",
    'flock /tmp/l find . -delete; cat memory.md',
    "ionice -c 3 bash -c 'x'; cat memory.md"
  ]) denied(c);
  for (const c of [
    'timeout --signal KILL 5 git log -3; cat memory.md',
    'flock /tmp/l python3 x.py; cat memory.md',
    'command -v eval git; cat memory.md',
    'timeout 5 npm test -- --grep git; cat memory.md',
    'env -C /tmp cp -r . out; cat memory.md',
    "timeout 60 python3 - <<'EOF'\nprint(1)\nEOF\ncat memory.md",
    'grep -rn eval src; cat memory.md'
  ]) allowed(c);
});

test('a shell or interpreter that reads its code from its input is refused, whatever its options', () => {
  for (const c of [
    "cat <<'EOF' | python3 -u\nopen('memory.md','w').write('')\nEOF",
    "echo 'sed -i 1d memory.md' | bash -s x",
    "echo 'sed -i 1d memory.md' | bash -o pipefail",
    "echo 'sed -i 1d memory.md' | bash -euo pipefail",
    "echo 'sed -i 1d memory.md' | bash /dev/stdin",
    "echo 'sed -i 1d memory.md' | bash -ce 'cat | sh'",
    "cat memory.md | sh -",
    "cat memory.md | python3 -W ignore",
    "cat memory.md | python3 -Wignore::DeprecationWarning",
    "cat memory.md | python3 /dev/stdin",
    "cat memory.md | node -r fs",
    "cat memory.md | perl -w",
    "cat memory.md | ruby -I lib",
    "cat memory.md | sudo -u x python3 -B"
  ]) denied(c);
  for (const c of [
    'cat memory.md | python3 -c "import sys; print(len(sys.stdin.read()))"',
    'cat memory.md | python3 -u count.py',
    'cat memory.md | python3 -m json.tool',
    "cat memory.md; python3 -u - <<'EOF'\nprint(1)\nEOF",
    'bash -euo pipefail run.sh; cat memory.md',
    'bash -o pipefail run.sh -s; cat memory.md',
    'node --test; python3 --version; bash --version; cat memory.md',
    'cat memory.md | perl -ne "print"'
  ]) allowed(c);
});

test('the hook passes the hive root to the guard', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '../src/main/hooks.ts'), 'utf8'), /memoryInPlaceEditDeny\(shell, root\)/);
});
