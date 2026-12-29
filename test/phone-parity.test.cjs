'use strict';

// A control on a shared desktop screen cannot ship while the phone silently lacks it. The record is
// src/shared/phoneParity.ts, the design docs/design/phone-parity-check.md, the finders test-support/phone-parity.cjs.
const test = require('node:test');
const assert = require('node:assert');
const loadTs = require('../test-support/load-ts.cjs');
const {
  COMPONENTS, GAP, PHONE_FILE, RECORD_FILE, readTree, desktopControls, phoneControls, parityProblems, recordTypeErrors
} = require('../test-support/phone-parity.cjs');

// Every id that may carry the reason 'gap, not decided'. Closed: a new control needs the phone or a real reason.
// Delete a line when its gap closes.
const GAPS = [
  'AskMeTab.openFile',
  'OpenAskAnswer.send on Card detail',
  'OpenAskAnswer.submit(MERGE_ANSWER,true) on Card detail',
  'TasksKanban.commitView(assignee=RETIRED_ASSIGNEE)',
  'TasksKanban.commitView(origin=null)',
  'TasksKanban/option default',
  'TasksKanban.dismissTask',
  'TaskDetailOverlay.move',
  'TaskDetailOverlay.assign',
  'CardEffortPicker.hivePatchTask(effort=_|undefined)',
  'CreditsCardRunControl.handleStart',
  'BacklogTab.loadProjects',
  'BacklogTab.saveEdit',
  'BacklogTab.openFile',
  'AgentStrip.setAgentNote',
  'AgentStrip.reorderAgents:setDragId(null)+setOverId(null)',
  'AgentStrip.controlUnhalt',
  'AgentStrip.renameAgent',
  'AgentStrip.stoppedAgentFix',
  'AgentStrip.agentSdkStop',
  'AgentStrip.setAddAgentOpen(true)',
  'AgentStrip.toggleRestoreMenu',
  'AgentStrip.removeRestorableAgent',
  'AgentDetailPanel.renameAgent',
  'AgentDetailPanel.setIdeOpen(true)',
  'AgentDetailPanel.openTerminal',
  'AgentDetailPanel.onKill',
  'AgentControlStrip.togglePause',
  'AgentControlStrip.unhalt|halt',
  'AgentHoldButton.setBusy(true):hiveSetAgentHold',
  'AgentControlStrip.sendSteer',
  'AgentDetailPanel.setSidebarTab',
  'AgentDetailPanel.setFullscreen',
  'MessageQueueComposer.clearQueue',
  'MessageQueueComposer.releaseQueuedMessage',
  'MessageQueueComposer.removeQueuedMessage',
  'MessageQueueComposer.pickFiles',
  'FreeFlowButton.toggle',
  'DormantAgentPanel.renameAgent',
  'DormantAgentPanel.agentSdkStop',
  'DormantAgentPanel.retire',
  'DormantAgentPanel.restoreTeam',
  'DormantAgentPanel.setAgentNote',
  'renderTasks.setTaskStatus(empty|_)',
  'renderTasks/option status',
  'renderTasks/option started',
  'renderTasks/option finished',
  'renderTasks.setTaskSortDir(asc|desc)',
  'secretField.api(/api/secret)',
  'makePagingBar.setTaskPage',
  'Ask Me: blocking N list',
  'Ask Me: earlier answers count',
  'Ask Me: ask age',
  'Ask Me: worker nickname',
  'Results: sent, filed or reopened confirmation',
  'Results: result age',
  'Tasks: row id, difficulty, effort and send-backs',
  'Card detail: steps',
  'Card detail: snip images',
  'Card detail: vault pass state',
  'Card detail: worker nickname',
  'Card detail: started, finished, updated and shelved times (phone only)',
  'Agents: context gauge',
  'Agents: why idle or stopped',
  'Agents: project and role'
];

const ASK = COMPONENTS + 'AskMeTab.tsx';
const TASKS = COMPONENTS + 'TasksKanban.tsx';
const FEEDBACK = COMPONENTS + 'FeedbackPanel.tsx';
const AGENT = COMPONENTS + 'AgentDetailPanel.tsx';

const TABS = COMPONENTS + 'SidebarTabs.tsx';
const BOX = COMPONENTS + 'AnswerBox.tsx';

const page = () => loadTs(PHONE_FILE).PHONE_PAGE;
/** A copy of the record a test may change. */
const recordCopy = () => {
  const { CONTROLS, OPTIONS, PHONE_ONLY, BADGE_GAPS } = loadTs(RECORD_FILE);
  return JSON.parse(JSON.stringify({ CONTROLS, OPTIONS, PHONE_ONLY, BADGE_GAPS }));
};

/** text with one place changed; a place that moved fails here, not as a mystery further down. */
function swap(text, from, to) {
  assert.strictEqual(text.split(from).length, 2, 'the source should hold this once: ' + from);
  return text.replace(from, () => to);
}
const before = (text, place, added) => swap(text, place, added + place);

function problems({ files, phone = page(), record = recordCopy(), gaps = GAPS } = {}) {
  return parityProblems({ desktop: desktopControls({ files }), phone: phoneControls(phone), record, gaps });
}

/** Exactly one problem, about id, holding every one of the texts. */
function onlyProblem(found, id, ...texts) {
  assert.strictEqual(found.length, 1, 'expected one problem, got:\n' + found.join('\n\n'));
  for (const text of [id, ...texts]) assert.ok(found[0].includes(text), 'the message should name ' + text + ':\n' + found[0]);
}
const about = (found, id) => assert.ok(found.some((p) => p.startsWith(id)), id + ' should be named in:\n' + found.join('\n\n'));

test('parity: every control on a shared desktop screen is on the phone or says why not', () => {
  assert.deepStrictEqual(problems(), []);
});

test('parity: a button, filter chip, static sort option or child-component button added to the desktop alone fails and names src/main/phonePage.ts', () => {
  const card = '<CardHeader task={t} ';
  const button = before(readTree(ASK), card, '<button onClick={() => void snooze(t)}>Snooze</button>');
  const found = problems({ files: { [ASK]: button } });
  onlyProblem(found, 'AskMeTab.snooze', PHONE_FILE, 'renderAsk, askCard', RECORD_FILE, "'AskMeTab.snooze': { phone:", 'notOnPhone');
  assert.match(found[0], /AskMeTab\.tsx:\d+\) is on the desktop Ask Me screen only/);

  const chip = before(readTree(TASKS), '{WAITING_ON.map((w) => (', '<ProjectChip label="Stale" onClick={() => commitView({ ...view, stale: true })} />');
  onlyProblem(problems({ files: { [TASKS]: chip } }), 'TasksKanban.commitView(stale=true)', PHONE_FILE, 'renderTasks');

  const sort = before(readTree(TASKS), '<option value="oldest">', '<option value="priority">Priority</option>');
  onlyProblem(problems({ files: { [TASKS]: sort } }), 'TasksKanban/option priority', PHONE_FILE);

  const parent = "import { SnoozeBar } from './SnoozeBar';\n" + before(readTree(ASK), card, '<SnoozeBar />');
  const child = 'export function SnoozeBar() { return <button onClick={() => window.cth.snoozeAll()}>Snooze all</button>; }';
  onlyProblem(problems({ files: { [ASK]: parent, [COMPONENTS + 'SnoozeBar.tsx']: child } }), 'SnoozeBar.snoozeAll', PHONE_FILE);
});

test('parity: a part moved onto a second shared screen needs its own entry there', () => {
  const both = "import { AskSortControl } from './AskMeTab';\n"
    + before(readTree(TASKS), '{WAITING_ON.map((w) => (', '<AskSortControl sort="newest" onChange={() => {}} />');
  about(problems({ files: { [TASKS]: both } }), 'AskSortControl/list ASK_SORTS on Tasks');
});

test('parity: a stale id fails', () => {
  const record = recordCopy();
  record.CONTROLS['AskMeTab.renamed'] = { notOnPhone: 'A reason.' };
  onlyProblem(problems({ record }), 'AskMeTab.renamed', 'stale', RECORD_FILE);
});

test('parity: two buttons that differ only in window.cth call or constant get two ids, the new one fails', () => {
  const dismiss = '<PixelButton size="sm" onClick={() => void act(r.id, () => window.cth.feedbackDismiss(r.id))}>';
  const archive = before(readTree(FEEDBACK), dismiss, dismiss.replace('feedbackDismiss', 'feedbackArchive') + 'Dismiss</PixelButton>');
  onlyProblem(problems({ files: { [FEEDBACK]: archive } }), 'FeedbackPanel.act(feedbackArchive)', PHONE_FILE);

  const chip = before(readTree(TASKS), '{WAITING_ON.map((w) => (', '<ProjectChip label="Lost" onClick={() => commitView({ ...view, assignee: LOST_ASSIGNEE })} />');
  onlyProblem(problems({ files: { [TASKS]: chip } }), 'TasksKanban.commitView(assignee=LOST_ASSIGNEE)', PHONE_FILE);
});

test('parity: a fixed value the desktop alone sets makes a new control, wherever the handler writes it', () => {
  const chipRow = '{WAITING_ON.map((w) => (';
  const chip = (handler) => [TASKS, chipRow, '<ProjectChip label="New" onClick={' + handler + '} />' + chipRow];
  const sortButton = 'onClick={() => onChange(s)}';
  const cases = [
    // A child's own value: its caller only shows setAskSort.
    ['AskSortControl.onChange(score)', ASK, sortButton, "onClick={() => onChange('score')}"],
    ['AskSortControl.onChange(score|_)', ASK, sortButton, "onClick={() => onChange(sort === s ? 'score' : s)}"],
    ['AskSortControl.onChange(by=score)', ASK, sortButton, "onClick={() => onChange({ by: 'score' })}"],
    // A press is a control too.
    ['AskSortControl.onChange(score)', ASK, sortButton, "onPointerDown={() => onChange('score')} " + sortButton],
    // Values inside an object argument.
    ['TasksKanban.commitView(sort=priority)', ...chip("() => commitView({ ...view, sort: 'priority' })")],
    ['TasksKanban.commitView(waiting=lime)', ...chip("() => commitView({ ...view, waiting: 'lime' })")],
    ['TasksKanban.commitView(sort=null)', ...chip('() => commitView({ ...view, sort: null })')],
    ['TasksKanban.commitView(waiting=lime|null)', ...chip("() => commitView({ ...view, waiting: view.stale ? 'lime' : null })")],
    // Values inside a nested call or an updater, and a second statement.
    ['TasksKanban.commitView(toggleGroup(stale))', ...chip("() => commitView(toggleGroup(view, 'stale'))")],
    ['TasksKanban.commitView(stale=true)', ...chip('() => commitView((v) => ({ ...v, stale: true }))')],
    ['TasksKanban.commitView(clearFilters):archiveAll', ...chip('() => { commitView(clearFilters(view)); archiveAll(); }')]
  ];
  const known = desktopControls();
  for (const [id, file, from, to] of cases) {
    const files = { [file]: swap(readTree(file), from, to) };
    assert.deepStrictEqual([...desktopControls({ files }).keys()].filter((k) => !known.has(k)), [id], to);
    onlyProblem(problems({ files }), id, PHONE_FILE);
  }
});

test('parity: a root pass-up control is found and fails with no entry; a child pass-up is not counted twice', () => {
  const root = 'export function ResultsTab({ onArchive }) { return <Row onOpen={() => openRow()} onArchive={onArchive} />; }\n'
    + 'function Row({ onOpen, onArchive }) { return <div><button onClick={onOpen} /><button onClick={() => onArchive()} /></div>; }';
  const files = { [COMPONENTS + 'ResultsTab.tsx']: root };
  const screens = [{ name: 'Results', roots: ['ResultsTab'], phone: 'renderResults' }];
  const desktop = desktopControls({ files, screens });
  assert.deepStrictEqual([...desktop.keys()].sort(), ['ResultsTab.onArchive', 'ResultsTab.openRow']);

  const record = { ...recordCopy(), CONTROLS: { 'ResultsTab.openRow': { phone: 'titleLink.openDetail' } }, OPTIONS: {} };
  about(parityProblems({ desktop, phone: phoneControls(page()), record, gaps: GAPS }), 'ResultsTab.onArchive');
});

test('parity: tsc run with a value added to each union in memory gives a type error in phoneParity.ts (none if a record is loosened to Partial or string keys, so the test fails)', () => {
  assert.deepStrictEqual(recordTypeErrors(), []);
  const FILTER = 'src/shared/tasksFilter.ts';
  const unions = {
    AskSort: [FILTER, "export type AskSort = DateSort | 'priority'", " | 'zz'"],
    TasksSort: [FILTER, "export type TasksSort = 'default' | 'newest' | 'oldest'", " | 'zz'"],
    FilterGroup: [FILTER, "export type FilterGroup = 'project' | 'assignee' | 'priority' | 'waiting' | 'origin'", " | 'zz'"],
    WaitingOn: [FILTER, "export type WaitingOn = 'lime' | 'card' | 'worker' | 'progress'", " | 'zz'"],
    OriginFilter: [FILTER, 'export type OriginFilter = typeof DAILY_REVIEW_KIND', " | 'zz'"],
    SidebarTab: ['src/shared/sidebarTab.ts', "export type SidebarTab = 'terminal' | 'messages' | 'traces' | 'git'", " | 'zz'"],
    TaskPriority: ['src/shared/taskPriority.ts', "export const TASK_PRIORITIES = ['next', 'high', 'medium', 'low'", ", 'zz'"]
  };
  for (const [union, [file, declaration, added]] of Object.entries(unions)) {
    const errors = recordTypeErrors({ [file]: swap(readTree(file), declaration, declaration + added) });
    assert.ok(errors.some((e) => /'?zz'? is missing/.test(e)), 'a value added to ' + union + ' should be a type error in ' + RECORD_FILE + ', got: ' + errors.join('; '));
  }
});

test('parity: a tab added to the agent detail panel alone fails and names src/main/phonePage.ts', () => {
  const tabs = before(readTree(TABS), "  { key: 'traces',", "  { key: 'usage', labelKey: 'sidebar.usage', icon: 'web' },\n");
  onlyProblem(problems({ files: { [TABS]: tabs } }), 'SidebarTabs/list TABS.usage', PHONE_FILE, 'renderFloor, agentCard', "'usage': { phone:");
});

test('parity: a value added to a list the desktop imports fails the same way', () => {
  const FILTER = 'src/shared/tasksFilter.ts';
  const sorts = swap(readTree(FILTER), "['newest', 'oldest', 'priority']", "['newest', 'oldest', 'priority', 'score']");
  onlyProblem(problems({ files: { [FILTER]: sorts } }), 'AskSortControl/list ASK_SORTS.score', PHONE_FILE, 'renderAsk');
});

test('parity: a button added inside the shared answer box fails on every screen that draws it', () => {
  const box = before(readTree(BOX), '{children}\n      </div>', '<PixelButton onClick={() => void window.cth.attachAnswerImage()}>Attach</PixelButton>');
  const found = problems({ files: { [BOX]: box } });
  const screens = ['Ask Me', 'Results', 'Card detail'];
  assert.strictEqual(found.length, screens.length, found.join('\n\n'));
  for (const screen of screens) about(found, 'AnswerBox.attachAnswerImage on ' + screen);
  for (const problem of found) assert.ok(problem.includes(PHONE_FILE), problem);
});

test('parity: a mapped constant with no typed record fails', () => {
  const mapped = before(readTree(ASK), '<CardHeader task={t} ', '{SNOOZE_SPANS.map((span) => <span key={span}>{span}</span>)}');
  onlyProblem(problems({ files: { [ASK]: mapped } }), 'AskMeTab/list SNOOZE_SPANS', PHONE_FILE, "OPTIONS['AskMeTab/list SNOOZE_SPANS']");
});

test('parity: 658 at 16025041e fails with no entry and with a false claim', () => {
  // Cut from that commit: the desktop mapped ASK_SORTS, the phone was given only the date sorts.
  const tab = `import { ASK_SORTS } from '@shared/tasksFilter';
export function AskSortControl({ sort, onChange }) {
  return <div>{ASK_SORTS.map((s) => (
    <ProjectChip key={s} label={translate(SORT_KEYS[s])} on={sort === s} onClick={() => onChange(s)} />
  ))}</div>;
}
export function AskMeTab() {
  return <div>{allWaiting.length > 0 && <AskSortControl sort={askSort} onChange={setAskSort} />}</div>;
}`;
  const phonePage = `<script>
  var ASK_SORTS = [{"id":"newest","label":"Newest first"},{"id":"oldest","label":"Oldest first"}];
  function renderAsk() {
    ASK_SORTS.forEach(function (opt) {
      var sb = el('button', 'tsort-btn asort-btn' + (askSort === opt.id ? ' on' : ''), opt.label);
      sb.onclick = function () { setAskSort(opt.id); render(); };
      sortRow.appendChild(sb);
    });
  }
  function render() { renderAsk(); }
  </script>`;
  const LIST = 'AskSortControl/list ASK_SORTS';
  const { OPTIONS, CONTROLS } = recordCopy();
  const record = { CONTROLS: { 'AskMeTab.setAskSort': CONTROLS['AskMeTab.setAskSort'] }, OPTIONS: { [LIST]: OPTIONS[LIST] }, PHONE_ONLY: {}, BADGE_GAPS: {} };
  const desktop = desktopControls({ files: { [ASK]: tab }, screens: [{ name: 'Ask Me', roots: ['AskMeTab'], phone: 'renderAsk, askCard' }] });
  const check = (over) => parityProblems({ desktop, phone: phoneControls(phonePage), record: { ...record, ...over }, gaps: [] });

  about(check({ OPTIONS: {} }), LIST);
  onlyProblem(check({}), LIST + '.priority', 'renderAsk/option priority', PHONE_FILE);
});

test('parity: sort row deleted while ASK_SORTS stays injected, handler removed, function no longer called: each fails and names the entry', () => {
  const now = page();
  const start = now.indexOf("put('a:sort:'");
  const end = now.indexOf('var shown = (active', start);
  assert.ok(start > 0 && end > start, 'the Ask Me sort row should be on the phone page');
  const noRow = now.slice(0, start) + now.slice(end);
  assert.match(noRow, /var ASK_SORTS = \[/);
  about(problems({ phone: noRow }), 'AskSortControl/list ASK_SORTS.priority');

  about(problems({ phone: swap(now, 'search.onchange = ', 'search.unused = ') }), 'TasksKanban.commitView(query)');
  about(problems({ phone: swap(now, 'return askCard(q);', "return el('div');") }), 'AskMeTab.dismiss');
});

test('parity: a Retired option added to the phone while its entry says gap fails as an unclaimed phone control', () => {
  assert.strictEqual(recordCopy().CONTROLS['TasksKanban.commitView(assignee=RETIRED_ASSIGNEE)'].notOnPhone, GAP);
  const phone = before(page(), 'aSel.value = taskAssignee;', "aSel.appendChild(el('option', null, 'Retired (' + opts.retired + ')'));\n");
  onlyProblem(problems({ phone }), 'renderTasks/option Retired', PHONE_FILE, RECORD_FILE, 'PHONE_ONLY');
});

test('parity: a blank reason fails', () => {
  const id = 'BacklogTab.openAddForm';
  for (const blank of ['', '  ']) {
    const record = recordCopy();
    record.CONTROLS[id] = { notOnPhone: blank };
    onlyProblem(problems({ record }), id, 'blank reason');
  }
  const record = recordCopy();
  record.PHONE_ONLY['agentCard.loadTail'] = '';
  onlyProblem(problems({ record }), 'agentCard.loadTail', 'blank reason');
});

test('parity: one more gap, a closed gap still listed, and a swap each fail', () => {
  const opened = 'BacklogTab.openAddForm';
  const closed = 'TasksKanban.dismissTask';
  const more = recordCopy();
  more.CONTROLS[opened] = { notOnPhone: GAP };
  onlyProblem(problems({ record: more }), opened, GAP);

  const fewer = recordCopy();
  fewer.CONTROLS[closed] = { phone: 'renderTasks.clearTaskFilters' };
  onlyProblem(problems({ record: fewer }), closed, 'no longer a gap');

  const swapped = recordCopy();
  swapped.CONTROLS[opened] = { notOnPhone: GAP };
  swapped.CONTROLS[closed] = { phone: 'renderTasks.clearTaskFilters' };
  const found = problems({ record: swapped });
  assert.strictEqual(found.length, 2, found.join('\n\n'));
  about(found, opened);
  about(found, closed);
});
