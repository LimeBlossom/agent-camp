'use strict';

// The phone parity check (docs/design/phone-parity-check.md): lists the controls on each shared desktop screen
// and on the phone page by reading their source, and compares both with src/shared/phoneParity.ts.

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const COMPONENTS = 'src/renderer/src/components/';
const PHONE_FILE = 'src/main/phonePage.ts';
const RECORD_FILE = 'src/shared/phoneParity.ts';
const GAP = 'gap, not decided';

// phone: the functions of the phone page that draw the same screen, for the failure message.
const SCREENS = [
  { name: 'Ask Me', roots: ['AskMeTab'], phone: 'renderAsk, askCard' },
  { name: 'Results', roots: ['ResultsTab'], phone: 'renderResults' },
  { name: 'Feedback', roots: ['FeedbackPanel'], phone: 'renderFeedback, feedbackCard' },
  { name: 'Tasks', roots: ['TasksKanban'], phone: 'renderTasks' },
  { name: 'Card detail', roots: ['TaskDetailOverlay'], phone: 'renderDetail' },
  { name: 'Backlog', roots: ['BacklogTab'], phone: 'renderBacklog, addRow' },
  { name: 'Agents', roots: ['AgentStrip', 'AgentDetailPanel', 'AgentDetailPanel#DormantAgentPanel'], phone: 'renderFloor, agentCard' }
];

// Components the finder does not enter. A handler passed to one still counts in the component that renders it.
// A generic part draws only what it is given; one with a list or an action of its own does not belong here.
const STOP = new Map([
  ['PixelButton', 'generic part'], ['PixelBadge', 'generic part'], ['MarkdownPreview', 'generic part'],
  ['CommandCenterPanel', 'another screen'], ['GitTab', 'another screen'], ['FilesTab', 'another screen'],
  ['ThreadsPanel', 'another screen'], ['ToolWaterfall', 'another screen'], ['SdkTranscriptView', 'another screen'],
  ['EditAgentModal', 'a window of its own'], ['PtyTerminalView', 'terminal'], ['TerminalView', 'terminal']
]);

const CONSTANT = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;
// Hover, drag-over, focus, key and loading events are not controls. A press (onMouseDown, onPointerDown, onTouchStart) is.
const EVENT_NOISE = /^on((Mouse|Pointer|Touch)(?!Down|Up|Start|End)|Drag(Over|Leave|End|Start|Enter)|Focus|Blur|Key|Load|Error|Wheel|Scroll|Animation|Transition|StreamData)/;
const CALL_NOISE = /^(stopPropagation|preventDefault|getState|then|catch|finally|trim|focus|blur|confirm|String|Number|Boolean)$/;

// Calls that only show or clear the state of the action next to them.
const FEEDBACK_NOISE = /^set\w*(Err|Error|Busy)$/;

const readTree = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const parse = (rel, text) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, /x$/.test(rel) ? ts.ScriptKind.TSX : ts.ScriptKind.JS);
const lineOf = (node) => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
function walk(node, visit) { visit(node); ts.forEachChild(node, (c) => walk(c, visit)); }
/** Like walk, but a named function inside is left out: it is its own place, reached when something calls it. */
function walkOwn(node, visit) { visit(node); ts.forEachChild(node, (c) => { if (!ts.isFunctionDeclaration(c)) walkOwn(c, visit); }); }

const calleeName = (call) => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : call.expression.getText());
const unwrap = (e) => (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) || ts.isVoidExpression(e) ? unwrap(e.expression) : e);

/** Stands for the side of a choice that is not written in the source: waiting === w ? null : w is null|_. */
const VARIABLE = '_';

/** The values an expression can take that are written in the source, or '' when it only passes a variable on. */
function fixedValue(expression) {
  const e = unwrap(expression);
  if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return e.text || 'empty';
  if (/^(true|false|null|undefined|-[\d.]+)$/.test(e.getText()) || (ts.isIdentifier(e) && CONSTANT.test(e.text))) return e.getText();
  if (ts.isPropertyAccessExpression(e) && CONSTANT.test(e.expression.getText())) return e.getText();
  if (ts.isConditionalExpression(e)) {
    const sides = [fixedValue(e.whenTrue), fixedValue(e.whenFalse)];
    return sides.some(Boolean) ? sides.map((side) => side || VARIABLE).join('|') : '';
  }
  if (ts.isArrayLiteralExpression(e)) return e.elements.map(fixedValue).filter(Boolean).join('+');
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.filter((p) => p.name).map((p) => {
      const value = ts.isPropertyAssignment(p) ? fixedValue(p.initializer) : '';
      return ts.isComputedPropertyName(p.name) ? value : p.name.getText() + (value && '=' + value);
    }).filter(Boolean).join(',');
  }
  // commitView(toggleGroup(view, 'origin')) and setForm((f) => ({ ...f, cwd })) are told apart by what is inside.
  if (ts.isCallExpression(e)) return CALL_NOISE.test(calleeName(e)) ? '' : calleeName(e) + literalArgs(e);
  if (ts.isArrowFunction(e)) return ts.isBlock(e.body) ? '' : fixedValue(e.body);
  return '';
}

function literalArgs(call) {
  const out = call.arguments.map(fixedValue).filter(Boolean);
  return out.length ? '(' + out.join(',') + ')' : '';
}

/** Whether a call stands on its own line, not as part of another expression. */
function isStatement(call) {
  let e = call.parent;
  while (ts.isVoidExpression(e) || ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isConditionalExpression(e) || ts.isBinaryExpression(e)) e = e.parent;
  return ts.isExpressionStatement(e);
}

const functionOf = (node) => ts.findAncestor(node, ts.isFunctionLike);

function callsIn(node, noise) {
  const calls = [];
  walk(node, (n) => { if (ts.isCallExpression(n) && !noise.test(calleeName(n))) calls.push(n); });
  return calls;
}

/** A handler that calls nothing is named by what it sets, or by its own text. */
function nameWithoutCall(handler) {
  let set = null;
  walk(handler, (n) => {
    if (!set && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) set = n.left.getText().split(/[.[]/)[0];
  });
  const chosen = unwrap(handler);
  if (!set && ts.isConditionalExpression(chosen)) return chosen.whenTrue.getText() + '|' + chosen.whenFalse.getText();
  return set ? 'set ' + set : handler.getText().replace(/\s+/g, '').slice(0, 40);
}

// ── desktop ──────────────────────────────────────────────────────────────────

/** The name of what a handler does, or null when it only stops the event. */
function desktopAction(handler) {
  const calls = callsIn(handler, CALL_NOISE);
  if (!calls.length) return callsIn(handler, /^(?!stopPropagation$|preventDefault$)/).length ? null : nameWithoutCall(handler);
  const bridge = calls.filter((c) => /^window\.cth\b/.test(c.expression.getText())).map(calleeName);
  const first = calls[0];
  // The other statements of the handler, so closing a menu first does not hide what the button does.
  const own = calls.filter((c) => isStatement(c) && !FEEDBACK_NOISE.test(calleeName(c)) && functionOf(c) === functionOf(first))
    .map((c) => calleeName(c) + literalArgs(c));
  const id = calleeName(first) + literalArgs(first);
  const named = [id, ...own].join('+');
  const rest = [...own.filter((name) => name !== id), ...bridge.filter((name) => !named.includes(name))];
  return id + (rest.length ? ':' + [...new Set(rest)].join('+') : '');
}

/** The prop names a component takes, so a local function that happens to be called onSave is not read as one. */
function propNames(component) {
  const names = new Set();
  let fn = null;
  walk(component, (n) => { if (!fn && ts.isFunctionLike(n)) fn = n; });
  const first = fn && fn.parameters[0];
  if (first && ts.isObjectBindingPattern(first.name)) first.name.elements.forEach((e) => names.add(e.name.getText()));
  else if (first) names.add(first.name.getText() + '.');
  return names;
}

/** The handler prop a control only passes on, or null when the control does something itself. A value written in the
 *  child, such as onChange('score'), is the child's own choice: the caller's handler does not show it. */
function passedUp(handler, props) {
  const propOf = (e) => {
    const x = unwrap(e);
    const isProp = ts.isIdentifier(x) ? props.has(x.text) : ts.isPropertyAccessExpression(x) && props.has(x.expression.getText() + '.');
    const name = ts.isPropertyAccessExpression(x) ? x.name.text : x.getText();
    return isProp && /^on[A-Z]/.test(name) ? name : null;
  };
  const calls = callsIn(handler, CALL_NOISE);
  if (calls.length) {
    const names = calls.map((c) => propOf(c.expression));
    return names.every(Boolean) && !calls.some(literalArgs) ? names[0] : null;
  }
  let e = unwrap(handler);
  if (ts.isConditionalExpression(e)) e = propOf(e.whenTrue) ? e.whenTrue : e.whenFalse;
  else if (ts.isBinaryExpression(e)) e = e.right;
  return propOf(e);
}

/** The constant a .map() runs over: LIST.map, LIST.filter(...).map, Object.keys(LIST).map. */
function mappedConstant(call) {
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'map') return null;
  let e = call.expression.expression;
  for (;;) {
    e = unwrap(e);
    if (ts.isIdentifier(e)) return CONSTANT.test(e.text) ? e.text : null;
    if (!ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return null;
    e = e.expression.expression.getText() === 'Object' && e.arguments.length ? e.arguments[0] : e.expression.expression;
  }
}

/** Whether a .map() runs over the constant itself, not over a filtered part of it. */
const mapsWholeList = (call) => ts.isIdentifier(unwrap(call.expression.expression));

/** The value one entry of a list stands for: a string, or an object's first property ({ key: 'git', labelKey: ... }).
 *  null when not written out. */
function listValue(entry) {
  if (ts.isStringLiteral(entry)) return entry.text;
  if (!ts.isObjectLiteralExpression(entry)) return null;
  const first = entry.properties[0];
  return first && ts.isPropertyAssignment(first) && ts.isStringLiteral(first.initializer) ? first.initializer.text : null;
}

/**
 * Every control on the shared desktop screens: Map id -> { screen, file, line, values }, values being those of a mapped list.
 * files overrides sources by repo path, so a test can change a screen without writing it. A root is a component,
 * or File#Component when its file has another name. The id of a part on several screens ends in " on <screen>".
 */
function desktopControls({ files = {}, screens = SCREENS } = {}) {
  const found = new Map();
  const sources = new Map();
  const exists = (rel) => rel in files || fs.existsSync(path.join(ROOT, rel));

  function source(rel) {
    if (sources.has(rel)) return sources.get(rel);
    const ast = parse(rel, rel in files ? files[rel] : readTree(rel));
    const imports = new Map();
    const declared = new Map();
    for (const st of ast.statements) {
      if (ts.isImportDeclaration(st) && st.importClause) {
        const from = st.moduleSpecifier.text;
        const base = from.startsWith('@/') ? 'src/renderer/src/' + from.slice(2)
          : from.startsWith('@shared/') ? 'src/shared/' + from.slice('@shared/'.length)
          : from.startsWith('.') ? path.posix.join(path.posix.dirname(rel), from) : null;
        const bindings = st.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) bindings.elements.forEach((e) => imports.set(e.name.text, { base, name: (e.propertyName || e.name).text }));
        if (st.importClause.name) imports.set(st.importClause.name.text, { base, name: 'default' });
      } else if (ts.isFunctionDeclaration(st) && st.name) declared.set(st.name.text, st);
      else if (ts.isVariableStatement(st)) st.declarationList.declarations.forEach((d) => declared.set(d.name.getText(), d));
    }
    const parsed = { rel, imports, declared };
    sources.set(rel, parsed);
    return parsed;
  }

  /** The values of a constant list, here or in the file it is imported from. null when they are not written out;
   *  the typed record still covers those. */
  function constantValues(src, name) {
    const from = src.imports.get(name);
    const file = from && from.base && [from.base + '.ts', from.base + '.tsx'].find(exists);
    if (file) return constantValues(source(file), from.name);
    const declared = src.declared.get(name);
    let list = declared && declared.initializer;
    while (list && (ts.isAsExpression(list) || ts.isSatisfiesExpression(list) || ts.isParenthesizedExpression(list))) list = list.expression;
    if (!list || !ts.isArrayLiteralExpression(list)) return null;
    const values = list.elements.map(listValue);
    return values.every((v) => v !== null) ? values : null;
  }

  function scan(rel, name, screen, isRoot, seen) {
    const key = rel + '#' + name;
    if (seen.has(key)) return;
    seen.add(key);
    const src = source(rel);
    const component = src.declared.get(name);
    if (!component) throw new Error('phone parity: ' + name + ' is not declared in ' + rel);
    const props = propNames(component);
    const add = (id, node, values = null) => {
      if (!found.has(id)) found.set(id, new Map());
      if (!found.get(id).has(screen)) found.get(id).set(screen, { screen, file: rel, line: lineOf(node), values });
    };

    walk(component, (n) => {
      if (ts.isCallExpression(n)) {
        const list = mappedConstant(n);
        if (list) add(name + '/list ' + list, n, mapsWholeList(n) ? constantValues(src, list) : null);
        // A module-level helper that returns markup is drawn here too.
        const helper = ts.isIdentifier(n.expression) && src.declared.get(n.expression.text);
        if (helper && /<[A-Za-z]/.test(helper.getText()) && /^[a-z]/.test(n.expression.text) && drawsMarkup(helper)) scan(rel, n.expression.text, screen, false, seen);
        return;
      }
      if (!ts.isJsxOpeningElement(n) && !ts.isJsxSelfClosingElement(n)) return;
      const tag = n.tagName.getText();
      for (const attr of n.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) { if (/^[a-z]/.test(tag)) add(name + '.{...' + attr.expression.getText().slice(0, 40) + '}', attr); continue; }
        const event = attr.name.getText();
        const value = attr.initializer;
        if (tag === 'option' && event === 'value' && value && ts.isStringLiteral(value)) add(name + '/option ' + (value.text || '(empty)'), n);
        if (!/^on[A-Z]/.test(event) || EVENT_NOISE.test(event) || !value || !ts.isJsxExpression(value) || !value.expression) continue;
        const up = passedUp(value.expression, props);
        const action = up ? isRoot && up : desktopAction(value.expression);
        if (action) add(name + '.' + action, n);
      }
      if (/^[a-z]/.test(tag) || tag.includes('.') || STOP.has(tag)) return;
      if (src.declared.has(tag)) { scan(rel, tag, screen, false, seen); return; }
      const from = src.imports.get(tag);
      if (!from || !from.base) return;
      const file = [from.base + '.tsx', from.base + '/index.tsx'].find(exists);
      if (!file) throw new Error('phone parity: cannot follow <' + tag + '> from ' + rel);
      scan(file, from.name, screen, false, seen);
    });
  }

  for (const screen of screens) {
    const seen = new Set();
    for (const root of screen.roots) {
      const [fileName, name = fileName] = root.split('#');
      scan(COMPONENTS + fileName + '.tsx', name, screen, true, seen);
    }
  }
  // A part two screens share needs an entry for each: one screen's phone claim says nothing about the other.
  const ids = new Map();
  for (const [id, places] of found) {
    for (const [screen, place] of places) ids.set(places.size > 1 ? id + ' on ' + screen.name : id, place);
  }
  return ids;
}

function drawsMarkup(node) {
  let jsx = false;
  walk(node, (n) => { if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) jsx = true; });
  return jsx;
}

// ── phone ────────────────────────────────────────────────────────────────────

const PHONE_NOISE = new RegExp(CALL_NOISE.source.slice(0, -2) + '|render|viewChanged|refresh|put)$');

function phoneAction(handler) {
  const calls = callsIn(handler, PHONE_NOISE);
  if (!calls.length) return ts.isIdentifier(handler) ? handler.text : nameWithoutCall(handler);
  const api = calls.find((c) => calleeName(c) === 'api');
  if (api) {
    let route = api.arguments[0];
    while (ts.isBinaryExpression(route)) route = route.left;
    // A fixed value in the body tells two buttons on one route apart, such as Merge and a typed answer.
    const body = api.arguments[1];
    const fixed = body && ts.isObjectLiteralExpression(body)
      ? body.properties.filter((p) => ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)).map((p) => ',' + p.name.getText() + '=' + p.initializer.text).join('') : '';
    return 'api(' + (ts.isStringLiteral(route) ? route.text : route.getText()) + fixed + ')';
  }
  return calleeName(calls[0]) + literalArgs(calls[0]);
}

const pageScript = (page) => page.slice(page.indexOf('<script>') + '<script>'.length, page.indexOf('</script>'));

/** Every control the phone page can draw, from the functions render() reaches: Map id -> line in the page script. */
function phoneControls(page) {
  const ast = parse('phone-page.js', pageScript(page));
  const functions = new Map();
  const lists = new Map();
  walk(ast, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) functions.set(n.name.text, n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isArrayLiteralExpression(n.initializer)) lists.set(n.name.text, n.initializer);
  });
  if (!functions.has('render')) throw new Error('phone parity: the phone page script has no render()');

  const isHandler = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)
    && /^on(click|change|input|submit)$/.test(n.left.name.text) && n.right.getText() !== 'null';
  // A shared builder (composer(..., onSend), chip(..., set)) only calls the handler it is given, so the control
  // belongs to each function that uses it: name -> which argument is the handler.
  const builders = new Map();
  const handedIn = (fn, handler) => fn.parameters.findIndex((p) => callsIn(handler, PHONE_NOISE).some((c) => {
    let uses = false;
    walk(c.expression, (n) => { if (ts.isIdentifier(n) && n.text === p.name.getText()) uses = true; });
    return uses && !ts.isPropertyAccessExpression(c.expression);
  }));
  functions.forEach((fn, name) => walk(fn.body, (n) => {
    if (isHandler(n) && handedIn(fn, n.right) >= 0) builders.set(name, handedIn(fn, n.right));
  }));

  const drawsControl = (loop) => {
    let draws = false;
    walk(loop, (n) => {
      if (isHandler(n) || (ts.isCallExpression(n) && n.expression.getText() === 'el' && /^'(option|button)'$/.test(n.arguments[0].getText()))) draws = true;
    });
    return draws;
  };

  const found = new Map();
  const reached = new Set();
  const queue = ['render'];
  while (queue.length) {
    const name = queue.pop();
    if (reached.has(name)) continue;
    reached.add(name);
    const add = (id, node) => { if (!found.has(id)) found.set(id, lineOf(node)); };
    walkOwn(functions.get(name).body, (n) => {
      if (ts.isIdentifier(n) && functions.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) queue.push(n.text);
      if (isHandler(n) && handedIn(functions.get(name), n.right) < 0) add(name + '.' + phoneAction(n.right), n);
      if (!ts.isCallExpression(n)) return;
      const callee = n.expression.getText();
      if (builders.has(callee)) {
        const handler = n.arguments[builders.get(callee)];
        add(name + '.' + (handler ? phoneAction(handler) : callee), n);
      }
      // One option per value, but only where the loop draws a control: the page also counts and sorts over its lists.
      if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'forEach' && drawsControl(n.arguments[0])) {
        const over = n.expression.expression;
        const list = ts.isArrayLiteralExpression(over) ? over : lists.get(over.getText());
        if (list) for (const value of listValues(list)) add(name + '/option ' + value, n);
      }
      if (callee === 'el' && n.arguments[0] && n.arguments[0].getText() === "'option'" && n.arguments[2]) {
        let text = n.arguments[2];
        while (ts.isBinaryExpression(text)) text = text.left;
        if (ts.isStringLiteral(text)) add(name + '/option ' + text.text.replace(/[\s(]+$/, ''), n);
      }
    });
  }
  return found;
}

function listValues(array) {
  return array.elements.map((e) => {
    if (ts.isStringLiteral(e)) return e.text;
    if (ts.isArrayLiteralExpression(e) && e.elements[0] && ts.isStringLiteral(e.elements[0])) return e.elements[0].text;
    const id = ts.isObjectLiteralExpression(e) && e.properties.find((p) => p.name && p.name.getText().replace(/['"]/g, '') === 'id');
    if (!id || !ts.isStringLiteral(id.initializer)) throw new Error('phone parity: cannot read the list value ' + e.getText());
    return id.initializer.text;
  });
}

const ENTRY_HELP = "{ phone: '<id of the phone control>' }\nIf the phone should not have it: { notOnPhone: '<why>' }";

// ── compare ──────────────────────────────────────────────────────────────────

/**
 * Every disagreement between the desktop, the phone and the record, as one message each. [] means parity holds.
 * gaps is the exact list of ids that may carry the reason GAP.
 */
function parityProblems({ desktop, phone, record, gaps }) {
  const problems = [];
  const claimed = new Set();
  const gapped = new Set();

  function checkEntry(id, entry) {
    if ('phone' in entry) {
      claimed.add(entry.phone);
      if (!phone.has(entry.phone)) {
        problems.push(id + ' says the phone has it as ' + entry.phone + ', but ' + PHONE_FILE + ' has no such control.\n'
          + 'Put the control back in ' + PHONE_FILE + ", or change the entry in " + RECORD_FILE + ".");
      }
    } else checkReason(id, entry.notOnPhone);
  }
  function checkReason(id, reason) {
    if (typeof reason !== 'string' || !reason.trim()) problems.push(id + ' in ' + RECORD_FILE + ' has a blank reason. Write why the two screens differ.');
    if (reason === GAP) gapped.add(id);
  }

  for (const [id, at] of desktop) {
    const list = /\/list /.test(id);
    const whereIs = (what) => what + ' (' + at.file + ':' + at.line + ') is on the desktop ' + at.screen.name + ' screen only.\n';
    const addPhone = 'Add it to the phone in ' + PHONE_FILE + ' (' + at.screen.phone + '), then add to ' + RECORD_FILE;
    if (list && record.OPTIONS[id]) {
      for (const value of at.values || []) {
        if (!(value in record.OPTIONS[id])) problems.push(whereIs(id + '.' + value) + addPhone + ", in OPTIONS['" + id + "']:\n  '" + value + "': " + ENTRY_HELP);
      }
      continue;
    }
    if (!list && record.CONTROLS[id]) continue;
    const where = whereIs(id);
    problems.push(where + (list
      ? addPhone + " a typed record OPTIONS['" + id + "'] with one entry per value."
      : addPhone + ":\n  '" + id + "': " + ENTRY_HELP));
  }
  for (const [id, entry] of Object.entries(record.CONTROLS)) {
    if (!desktop.has(id)) problems.push(id + ' in ' + RECORD_FILE + ' is stale: no shared desktop screen has it. Rename or delete the entry.');
    checkEntry(id, entry);
  }
  for (const [list, entries] of Object.entries(record.OPTIONS)) {
    // A record named after its type alone covers values no mapped list shows, such as static <option>s.
    if (list.includes('/list ') && !desktop.has(list)) problems.push('OPTIONS ' + list + ' in ' + RECORD_FILE + ' is stale: no shared desktop screen maps it. Rename or delete it.');
    for (const [value, entry] of Object.entries(entries)) checkEntry(list + '.' + value, entry);
  }
  for (const [id, reason] of Object.entries(record.PHONE_ONLY)) {
    if (!phone.has(id)) problems.push(id + ' in PHONE_ONLY (' + RECORD_FILE + ') is stale: ' + PHONE_FILE + ' has no such control.');
    if (claimed.has(id)) problems.push(id + ' is in PHONE_ONLY and also claimed by a desktop entry in ' + RECORD_FILE + '. Delete one.');
    checkReason(id, reason);
  }
  for (const [id, reason] of Object.entries(record.BADGE_GAPS)) checkReason(id, reason);
  for (const id of phone.keys()) {
    if (!claimed.has(id) && !(id in record.PHONE_ONLY)) {
      problems.push(id + ' is on the phone (' + PHONE_FILE + ') but no entry in ' + RECORD_FILE + ' names it.\n'
        + "If a desktop control does the same, change its entry to { phone: '" + id + "' }. If not, add it to PHONE_ONLY with the reason.");
    }
  }
  const allowed = new Set(gaps);
  for (const id of gapped) if (!allowed.has(id)) problems.push(id + " may not use the reason '" + GAP + "': that list is closed. Add the control to the phone, or write the real reason.");
  for (const id of allowed) if (!gapped.has(id)) problems.push(id + ' is no longer a gap. Delete it from GAPS in test/phone-parity.test.cjs.');
  return problems;
}

/** Type errors in the record when a source file is replaced in memory. The record's own imports are checked with it. */
const libs = new Map();
function recordTypeErrors(files = {}) {
  const options = { strict: true, lib: ['lib.es2022.d.ts'], noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, types: [] };
  const host = ts.createCompilerHost(options);
  const relative = (file) => path.relative(ROOT, path.resolve(ROOT, file)).split(path.sep).join('/');
  const { readFile, fileExists } = host;
  host.fileExists = (file) => relative(file) in files || fileExists(file);
  host.readFile = (file) => (relative(file) in files ? files[relative(file)] : readFile(file));
  host.getSourceFile = (file, target) => {
    // The library files never change between runs and are most of the parsing.
    if (/[\\/]node_modules[\\/]/.test(file)) {
      if (!libs.has(file)) libs.set(file, ts.createSourceFile(file, readFile(file), target));
      return libs.get(file);
    }
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, target);
  };
  const program = ts.createProgram([path.join(ROOT, RECORD_FILE)], options, host);
  const record = program.getSourceFile(path.join(ROOT, RECORD_FILE));
  if (!record) return ['cannot read ' + RECORD_FILE];
  return program.getSemanticDiagnostics(record).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

module.exports = { ROOT, SCREENS, GAP, PHONE_FILE, RECORD_FILE, COMPONENTS, readTree, desktopControls, phoneControls, parityProblems, recordTypeErrors };
