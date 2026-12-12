'use strict';
// Card 2220: an ASK ME image's alt text is its label, so Lime can tell option A from option B
// on the phone and on the desktop; and a decision cannot ship two or more images without labels.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { askLime, createCard } = loadTs('src/main/campTools.ts');
const { parsePhoneMarkdown, phoneMediaNode } = loadTs('src/main/phoneMarkdown.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

// ---- desktop: MarkdownPreview, rendered through the real react-markdown ----

function loadMarkdownPreview() {
  const code = fs.readFileSync('src/renderer/src/markdown/MarkdownPreview.tsx', 'utf8');
  const out = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => {
    if (name === '@/hooks/useWorkspaceImage') return { useWorkspaceImage: (root, rel) => ({ status: 'ready', url: `blob:${root}/${rel}` }) };
    if (name === '@/media/openMedia') return { openMediaExternally: async () => {} };
    if (name === '@/i18n/useDirection') return { useRtl: () => false };
    if (name === './mdLinks') return loadTs('src/renderer/src/markdown/mdLinks.ts');
    if (name === './remarkSoftBreaks') return loadTs('src/renderer/src/markdown/remarkSoftBreaks.ts');
    if (name === './rehypeAutoDir') return loadTs('src/renderer/src/markdown/rehypeAutoDir.ts');
    if (name === '@shared/imageTypes') return loadTs('src/shared/imageTypes.ts');
    return require(name);
  };
  new Function('React', 'module', 'exports', 'require', out)(React, mod, mod.exports, req);
  return mod.exports.MarkdownPreview;
}

const TWO_IMAGE_ASK = '**Which font?**\n\n![optA_merged_font0](/hive/shots/a.png)\n\n![optB_split_font1](/hive/shots/b.png)\n\n- A\n- B';

test('desktop ASK ME card shows each image\'s alt text as a visible caption under it', () => {
  const MarkdownPreview = loadMarkdownPreview();
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(MarkdownPreview, { source: TWO_IMAGE_ASK, variant: 'card', roots: ['/hive'] }));
  for (const label of ['optA_merged_font0', 'optB_split_font1']) {
    const caption = new RegExp(`<[a-z]+ class="cth-md-caption"[^>]*>${label}</`);
    assert.match(html, caption, `caption text for ${label}, not only an alt attribute: ${html}`);
  }
  assert.ok(html.indexOf('blob:/hive/shots/a.png') < html.indexOf('>optA_merged_font0<'), 'the caption sits under its image');
});

test('desktop: an image with no alt text gets no empty caption', () => {
  const MarkdownPreview = loadMarkdownPreview();
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(MarkdownPreview, { source: '**One?**\n\n![](/hive/shots/a.png)', variant: 'card', roots: ['/hive'] }));
  assert.ok(html.includes('blob:/hive/shots/a.png'), html);
  assert.ok(!html.includes('cth-md-caption'), html);
});

// ---- phone: the page's markdown subset and the node it builds ----

class FakeNode {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.textContent = ''; }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
}
const fakeDoc = { createElement: (tag) => new FakeNode(tag), createTextNode: (text) => ({ text }) };
const walk = (n, out = []) => { out.push(n); for (const c of n.children ?? []) walk(c, out); return out; };

test('phone parser keeps a written alt text as the image caption, and none for a bare path', () => {
  const spans = parsePhoneMarkdown(TWO_IMAGE_ASK).flatMap((b) => b.spans).filter((s) => s.kind === 'img');
  assert.deepEqual(spans.map((s) => s.caption), ['optA_merged_font0', 'optB_split_font1']);
  const bare = parsePhoneMarkdown('![](/x/a.png) and `/x/b.png`').flatMap((b) => b.spans).filter((s) => s.kind === 'img');
  assert.equal(bare.length, 2);
  assert.ok(bare.every((s) => !s.caption), JSON.stringify(bare));
});

test('phone page renders the caption as visible text under the image', () => {
  const span = parsePhoneMarkdown('![optA_merged_font0](/hive/shots/a.png)')[0].spans[0];
  const node = phoneMediaNode(span, fakeDoc, '/api/file?p=a');
  const nodes = walk(node);
  const imgAt = nodes.findIndex((n) => n.tagName === 'IMG');
  const capAt = nodes.findIndex((n) => n.className === 'cap' && n.textContent === 'optA_merged_font0');
  assert.ok(imgAt >= 0, 'an image');
  assert.equal(nodes[imgAt].src, '/api/file?p=a');
  assert.ok(capAt > imgAt, 'a caption element after the image, carrying the alt text');
  assert.ok(PHONE_PAGE.includes('phoneMediaNode'), 'the page builds media through phoneMediaNode');
  assert.match(PHONE_PAGE, /\.cap\s*\{/, 'the page styles the caption');
});

test('phone page: an uncaptioned image is a plain image', () => {
  const span = parsePhoneMarkdown('`/hive/shots/a.png`')[0].spans[0];
  const node = phoneMediaNode(span, fakeDoc, '/api/file?p=a');
  assert.equal(node.tagName, 'IMG');
});

// ---- ask_lime: a decision with 2+ images needs a distinct label on each ----

function hive(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ask-captions-'));
  t.after(() => rmTree(dir));
  const shot = (rel) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, rel); return p; };
  const ask = (opts) => askLime({ hiveRoot: path.join(dir, 'hive'), agentId: 'god', cardId: 'c', outboxDir: path.join(dir, 'out'), resolveHeadFn: () => 'abcdef1234567890', ...opts });
  return { dir, shot, ask };
}

const OPTS = '\n\n- A\n- B';

test('ask_lime refuses a decision whose two images carry no alt text', (t) => {
  const { shot, ask } = hive(t);
  const a = shot('x/a.png'), b = shot('x/b.png');
  const res = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**\n\n![](${a})\n\n![](${b})${OPTS}` });
  assert.equal(res.ok, false);
  assert.match(res.error, /label|alt/i);
});

test('ask_lime refuses a decision whose images share one alt text', (t) => {
  const { shot, ask } = hive(t);
  const a = shot('x/a.png'), b = shot('x/b.png');
  const res = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**\n\n![shot](${a})\n\n![shot](${b})${OPTS}` });
  assert.equal(res.ok, false);
  assert.match(res.error, /label|alt/i);
});

test('ask_lime refuses a decision whose attached images share a file name (alt comes from it)', (t) => {
  const { shot, ask } = hive(t);
  const res = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**${OPTS}`, images: [shot('a/frame.png'), shot('b/frame.png')] });
  assert.equal(res.ok, false);
  assert.match(res.error, /label|alt/i);
});

test('ask_lime refuses a decision with two backticked image paths (no label to show)', (t) => {
  const { shot, ask } = hive(t);
  const a = shot('x/a.png'), b = shot('x/b.png');
  const res = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**\n\n\`${a}\`\n\n\`${b}\`${OPTS}` });
  assert.equal(res.ok, false);
  assert.match(res.error, /label|alt/i);
});

test('ask_lime accepts a decision whose images carry distinct labels, and a single unlabeled image', (t) => {
  const { shot, ask } = hive(t);
  const a = shot('x/a.png'), b = shot('x/b.png');
  const labelled = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**\n\n![A merged](${a})\n\n![B split](${b})${OPTS}` });
  assert.equal(labelled.ok, true, labelled.error);
  const attached = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**${OPTS}`, images: [shot('y/optA.png'), shot('y/optB.png')] });
  assert.equal(attached.ok, true, attached.error);
  const single = ask({ kind: 'decision', answers: ['A', 'B'], questionMd: `**Which?**\n\n![](${a})${OPTS}` });
  assert.equal(single.ok, true, single.error);
});

test('create_card refuses an ask on the new card with two unlabeled images', (t) => {
  const { dir } = hive(t);
  const res = createCard({ hiveRoot: path.join(dir, 'hive'), title: 'Pick a font', project: 'PokeCamp', assignee: 'grookey', outboxDir: path.join(dir, 'out'),
    questionMd: '**Which?**\n\n![](/x/a.png)\n\n![](/x/b.png)' + OPTS, answers: ['A', 'B'] });
  assert.equal(res.ok, false);
  assert.match(res.error, /label|alt/i);
});
