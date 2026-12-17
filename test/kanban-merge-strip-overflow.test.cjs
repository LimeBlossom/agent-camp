const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'src', 'renderer', 'src', 'components');
const kanban = fs.readFileSync(path.join(dir, 'TasksKanban.tsx'), 'utf8');
const strip = fs.readFileSync(path.join(dir, 'MergeProgressStrip.tsx'), 'utf8');

test('kanban column clips its overflow', () => {
  assert.match(kanban, /minWidth: 170, minHeight: 0, overflow: 'hidden'/);
});

test('merge progress strip is capped and scrolls itself', () => {
  const root = strip.match(/data-testid="merge-progress" style=\{\{([^}]*)\}\}/)[1];
  assert.match(root, /flexShrink: 0/);
  assert.match(root, /maxHeight/);
  assert.match(root, /overflowY: 'auto'/);
});
