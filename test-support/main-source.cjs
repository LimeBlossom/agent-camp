'use strict';
// Card 4500 split hive.ts and index.ts into modules beside them. A test that reads one of them as text reads the
// file plus its split modules, so a check keeps finding the code wherever the split put it.
const fs = require('node:fs');
const path = require('node:path');

const MAIN_DIR = path.resolve(__dirname, '..', 'src', 'main');
const HIVE_MODULES = ['hiveTypes', 'hiveSetup', 'hiveCodexSetup', 'hivePrompts', 'hiveRouting', 'hivePool', 'hiveRework', 'hiveCampMcp', 'hivePromptFiles', 'hivePaths', 'hiveEmit', 'hiveRoutePass', 'hiveMerge', 'hiveModelRuns',
  'hiveDoneGates', 'hiveReview', 'hiveAutoMerge', 'hiveTaskMessages', 'hiveContext', 'hiveIo', 'hiveDocs'];

function readGroup(first, modules) {
  return [first, ...modules].map((m) => path.join(MAIN_DIR, m + '.ts')).filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
}

// In the order their code sat in index.ts before the split.
const MAIN_MODULES = ['mainBoot', 'mainPty', 'mainBeats', 'mainSlack', 'mainWindow', 'mainSpawn', 'mainIpc', 'mainStall', 'mainPool', 'mainEngine',
  'mainLimits', 'mainSpawnRequests', 'mainBrokers', 'mainServices', 'mainNudges'];

/** hive.ts and the hive*.ts modules split out of it, as one text. */
function hiveSource() { return readGroup('hive', HIVE_MODULES); }

const INSTALL_DOC = /^\/\*\* Load-time steps of index\.ts, run in their original order \(index\.ts calls \w+\)\. \*\/$/;
const SETTER_DOC = /^\/\*\* Other modules assign \w+ through this setter \(an import cannot be assigned\)\. \*\/$/;

/** Body text of an install function, dedented by the two spaces the split added, leaving template literal lines alone. */
function dedentBody(ts, sf, fn) {
  const start = fn.body.getStart(sf) + 1; const end = fn.body.end - 1;
  const spans = [];
  const visit = (n) => { if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) spans.push([n.getStart(sf), n.end]); ts.forEachChild(n, visit); };
  visit(fn.body);
  let out = ''; let at = start;
  for (const line of sf.text.slice(start, end).split('\n')) {
    const inTemplate = spans.some(([s, e]) => at > s && at < e);
    out += (inTemplate ? line : line.replace(/^ {1,2}/, '')) + '\n'; at += line.length + 1;
  }
  return out.replace(/\n$/, '');
}

/** index.ts and the main*.ts modules split out of it, shown as the one program they replaced: each install function's
 *  body sits where index.ts calls it, an \`export let X!: T\` hoist is its \`const X = ...\` again (\`let\` when something
 *  else assigns X), and declarations lose \`export \`. A test that reads or lifts index.ts code reads it as written. */
function indexSource() {
  const ts = require('typescript');
  // The install sequence moved from index.ts into installHive (hiveInstall.ts) when the hive moved to a utilityProcess:
  // read it there and show it as the top-level calls index.ts used to make.
  const seqFile = path.join(MAIN_DIR, 'hiveInstall.ts');
  const seq = fs.existsSync(seqFile) ? /export function installHive\(.*\): void \{\n([\s\S]*?)\n\}/.exec(fs.readFileSync(seqFile, 'utf8')) : null;
  const index = seq ? seq[1].split('\n').map((l) => l.replace(/^ {2}/, '')).filter((l) => /^install\w+\(\);$/.test(l)).join('\n') + '\n'
    : fs.readFileSync(path.join(MAIN_DIR, 'index.ts'), 'utf8');
  const callOrder = [...index.matchAll(/^(install\w+)\(\);$/gm)].map((m) => m[1]);
  const texts = Object.fromEntries(MAIN_MODULES.map((m) => [m, fs.readFileSync(path.join(MAIN_DIR, m + '.ts'), 'utf8')]));
  const everything = Object.values(texts).join('\n');
  const segments = [{ key: -1, text: index.split('\n').filter((l) => !/^install\w+\(\);$/.test(l)).join('\n') }];
  let key = -1;
  const setters = [...everything.matchAll(/^export function (set\w+)\(value: typeof (\w+)\): void \{$/gm)].map((s) => [s[1], s[2]]);
  for (const m of MAIN_MODULES) {
    let sf = ts.createSourceFile(m + '.ts', texts[m], ts.ScriptTarget.Latest, true);
    // The split turned `X = v` in other modules into `setX(v)`: show the assignment again.
    const edits = [];
    const visit = (n) => {
      const s = ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.arguments.length === 1 && setters.find(([f]) => f === n.expression.text);
      if (s) edits.push([n.getStart(sf), n.end, s[1] + ' = ' + n.arguments[0].getText(sf)]);
      else ts.forEachChild(n, visit);
    };
    visit(sf);
    if (edits.length) {
      let t = texts[m];
      for (const [a, b, r] of edits.sort((x, y) => y[0] - x[0])) t = t.slice(0, a) + r + t.slice(b);
      sf = ts.createSourceFile(m + '.ts', t, ts.ScriptTarget.Latest, true);
    }
    const hoists = new Map();
    for (const st of sf.statements) {
      const t = st.getText(sf); const h = /^export let (\w+)!: [^\n]*;$/.exec(t);
      if (h) hoists.set(h[1], sf.text.slice(st.getFullStart(), st.getStart(sf)));
    }
    let text = '';
    for (const st of sf.statements) {
      const lead = sf.text.slice(st.getFullStart(), st.getStart(sf));
      const own = st.getText(sf);
      const name = ts.isFunctionDeclaration(st) && st.name ? st.name.text : '';
      if (/^export let \w+!: /.test(own)) continue;
      if (callOrder.includes(name) && INSTALL_DOC.test(lead.trim())) {
        segments.push({ key, text }); text = ''; key = callOrder.indexOf(name);
        text += dedentBody(ts, sf, st).replace(/^(\w+) = /gm, (all, x) => {
          if (!hoists.has(x)) return all;
          const reassigned = new RegExp('^\\s*' + x + '\\s*(?:=(?![=>])|\\+\\+|--|[-+|&]=)', 'gm');
          const kind = (everything.match(reassigned) || []).length > 1 || everything.includes('function set' + x[0].toUpperCase() + x.slice(1) + '(value: typeof ' + x + ')') ? 'let' : 'const';
          return hoists.get(x).replace(/^\n+/, '') + kind + ' ' + x + ' = ';
        });
        continue;
      }
      if (SETTER_DOC.test(lead.trim())) continue;
      text += lead + own.replace(/^export (?=(?:async )?function[ *]|const |let |interface |type |class |enum )/, '');
    }
    segments.push({ key, text });
  }
  return segments.map((s, i) => [s, i]).sort((a, b) => a[0].key - b[0].key || a[1] - b[1]).map(([s]) => s.text).join('\n');
}

module.exports = { hiveSource, indexSource, HIVE_MODULES, MAIN_MODULES, MAIN_DIR };
