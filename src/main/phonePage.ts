import { parsePhoneMarkdown, phoneMediaNode } from './phoneMarkdown';
import { PHONE_ASK_PARTS } from './phoneAskParts';
import { DEFAULT_APP_TITLE } from '../shared/themePack';
import { askSortOrDefault, compareByDate, ASK_SORTS, SORT_LABELS } from '../shared/tasksFilter';
import { DAILY_REVIEW_KIND, DAILY_REVIEW_LABEL } from '../shared/cardOrigin';

/** The phone view's single page (served by phone.ts). Self-contained: inline
 *  CSS and JS, no external requests. Agent text is set with textContent. */
export const PHONE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#FFF8E7">
<title>${DEFAULT_APP_TITLE}</title>
<style>
:root {
  --bg: #FFF8E7; --card: #FFFDF6; --ink: #1A1320; --ink2: #6B5878; --line: #D9CDB8;
  --accent: #6E1423; --warn: #D9822B; --busy: #2F6FA3; --chip: #F1E8D6;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #17131C; --card: #221C29; --ink: #F1EAF5; --ink2: #A898B3; --line: #3A3142;
    --accent: #E0708A; --warn: #F0A050; --busy: #6FA8DC; --chip: #2D2535; }
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
header { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 12px 16px 8px;
  display: flex; align-items: baseline; justify-content: space-between; border-bottom: 1px solid var(--line); }
header h1 { font-size: 17px; margin: 0; }
header small { color: var(--ink2); font-size: 12px; }
main { padding: 12px 16px 96px; max-width: 720px; margin: 0 auto; }
nav { position: fixed; bottom: 0; left: 0; right: 0; display: flex; background: var(--card);
  border-top: 1px solid var(--line); padding-bottom: env(safe-area-inset-bottom); z-index: 3; }
nav button { flex: 1; padding: 12px 0 10px; border: 0; background: none; color: var(--ink2); font-size: 14px; }
nav button.on { color: var(--accent); font-weight: 600; }
nav .badge { display: inline-block; min-width: 18px; padding: 0 5px; margin-left: 4px; border-radius: 9px;
  background: var(--warn); color: #fff; font-size: 12px; line-height: 18px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin-bottom: 10px; }
.row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.name { font-weight: 600; }
.model { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink2); font-size: 12px; }
.status { font-size: 12px; padding: 1px 8px; border-radius: 9px; background: var(--chip); color: var(--ink2); }
.row .status { flex: none; }
.status.working, .status.thinking { background: var(--busy); color: #fff; }
.status.blocked, .status.review, .status.waiting { background: var(--warn); color: #fff; }
.action { color: var(--ink2); font-size: 14px; margin-top: 4px; overflow-wrap: anywhere; }
.action.live { color: var(--ink); font-weight: 600; font-size: 15px; }
.age { color: var(--ink2); font-size: 12px; margin-top: 2px; }
button:disabled { opacity: .5; }
.modelbox select { margin-top: 8px; max-width: 100%; padding: 6px; border: 1px solid var(--line); border-radius: 8px; background: var(--chip); color: var(--ink); font-size: 14px; }
.modelbox .tailbtn { margin-right: 8px; }
.tailbtn { margin-top: 8px; padding: 6px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--chip); color: var(--ink); font-size: 14px; }
.tail { white-space: pre-wrap; overflow-wrap: anywhere; font: 13px/1.5 ui-monospace, Menlo, Consolas, monospace; margin-top: 8px;
  max-height: 50vh; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--chip); }
.reply { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; margin-top: 8px;
  border-left: 3px solid var(--line); padding-left: 8px; max-height: 40vh; overflow-y: auto; }
.muted { color: var(--ink2); font-size: 13px; }
.wrap { overflow-wrap: anywhere; }
.q { overflow-wrap: anywhere; margin: 6px 0; }
.q p, .q h3, .q ul, .q pre { margin: 0 0 8px; }
.q h3 { font-size: 16px; }
.q ul { padding-left: 20px; }
.q li.num { list-style: none; margin-left: -14px; }
.q code { font: 13px ui-monospace, Menlo, monospace; background: var(--chip); padding: 0 3px; border-radius: 4px; }
.q pre { white-space: pre-wrap; background: var(--chip); padding: 6px 8px; border-radius: 6px; }
.q pre code { padding: 0; }
.q audio { display: block; width: 100%; margin: 8px 0; }
.tlink { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
.btnrow { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 6px; }
.back { margin-bottom: 10px; }
.qa { border-left: 3px solid var(--line); padding-left: 8px; margin: 8px 0; }
.qa.dismissed { opacity: 0.6; }
.notes { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; }
.q img, .q video { display: block; max-width: 100%; margin: 8px 0; border-radius: 6px; border: 1px solid var(--line); }
.q .fig { display: block; margin: 8px 0; }
.q .fig img { margin: 0; }
.q .cap { display: block; margin-top: 4px; font-size: 14px; font-weight: 600; color: var(--ink2); overflow-wrap: anywhere; }
textarea { width: 100%; min-height: 72px; padding: 8px; font: inherit; color: var(--ink); background: var(--bg);
  border: 1px solid var(--line); border-radius: 8px; resize: vertical; }
input[type=password], input[type=text], select { width: 100%; padding: 8px; font: inherit; color: var(--ink); background: var(--bg);
  border: 1px solid var(--line); border-radius: 8px; }
.send { margin-top: 6px; padding: 8px 16px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; font-size: 15px; }
.send:disabled { opacity: 0.5; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: var(--ink2); margin: 16px 0 6px; }
.task { padding: 8px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.task:last-child { border-bottom: 0; }
.pmerge { font-family: ui-monospace, monospace; font-size: 13px; padding: 2px 0; white-space: pre-wrap; }
.pmerge.over { color: var(--warn); }
.pchips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.pchip { padding: 6px 12px; border: 1px solid var(--line); border-radius: 16px; background: var(--chip); color: var(--ink); font-size: 14px; }
.wchip { padding: 6px 12px; border: 1px solid var(--line); border-radius: 16px; background: var(--chip); color: var(--ink); font-size: 14px; }
.wchip.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.focusbox { margin-bottom: 10px; }
.focusbox label { display: block; margin-bottom: 4px; font-weight: 600; }
.mochips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.mochip { padding: 6px 12px; border: 1px solid var(--line); border-radius: 16px; background: var(--chip); color: var(--ink); font-size: 14px; }
.mochip.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.prio-line { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
.prio-badge { padding: 2px 10px; border: 1px solid var(--line); background: transparent; color: var(--ink2); font: 13px ui-monospace, monospace; min-width: 40px; min-height: 32px; }
.pchip.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.err { color: var(--warn); font-size: 13px; margin-top: 4px; }
.gate { text-align: center; padding: 48px 16px; }
.limits { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.lchip { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px;
  background: var(--card); border: 1px solid var(--line); border-radius: 6px;
  padding: 4px 8px; font-size: 13px; line-height: 1.3; }
.ltag { color: var(--ink2); font-weight: 600; }
.lres { color: var(--warn); font-weight: 600; }
.lpool { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.lsep, .lbar { color: var(--ink2); opacity: 0.5; }
.lseg { display: inline-flex; align-items: baseline; gap: 3px; }
.lreset { color: var(--ink2); font-size: 12px; }
.lok { color: var(--ink); }
.lwarn { color: var(--warn); font-weight: 600; }
.ldanger { color: var(--accent); font-weight: 600; }
.tfilter-bar { margin-bottom: 10px; }
.tfilter-row { display: flex; gap: 8px; margin-top: 6px; }
.tsearch {
  flex: 1; min-width: 0; width: 100%; box-sizing: border-box; padding: 7px 10px; font-size: 13px; font-family: inherit;
  background: var(--chip); color: var(--ink); border: 1px solid var(--line); border-radius: 8px; outline: none;
}
.tsearch::placeholder { color: var(--ink); opacity: 0.5; }
.tselect {
  flex: 1; min-width: 0; padding: 7px 10px; font-size: 13px; font-family: inherit;
  background: var(--chip); color: var(--ink); border: 1px solid var(--line);
  border-radius: 8px; outline: none; -webkit-appearance: none; appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236B5878' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'%3E%3C/polyline%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 8px center;
  padding-right: 24px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.tactive-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 6px; font-size: 12px; }
.tclear-btn { background: none; border: none; padding: 2px 4px; color: var(--accent); font-size: 12px; font-weight: 600; cursor: pointer; text-decoration: underline; }
.tsort-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.tsort-label { font-size: 12px; color: var(--ink2); font-weight: 600; }
.tsort-btn, .tsort-dir { padding: 4px 10px; border: 1px solid var(--line); border-radius: 14px; background: var(--chip); color: var(--ink); font-size: 12px; cursor: pointer; }
.tsort-btn.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.tsort-dir { margin-left: auto; }
.tpaging { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 8px 0; font-size: 13px; color: var(--ink2); }
.tpage-btns { display: flex; align-items: center; gap: 6px; }
.tpage-btn { padding: 5px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--ink); font-size: 13px; font-weight: 500; cursor: pointer; }
.tpage-btn:disabled { opacity: 0.35; cursor: default; }
.tpage-num { font-size: 12px; color: var(--ink2); font-weight: 600; }
.fbshot { display: block; width: 100%; max-height: 220px; object-fit: contain; margin: 8px 0; border-radius: 6px; background: var(--chip); }
.fbnote { width: 100%; min-height: 64px; margin: 6px 0; padding: 8px; font: inherit; box-sizing: border-box; }
.fbpick { width: 100%; margin: 6px 0; padding: 8px; font: inherit; }
.fbdismiss { background: var(--chip); color: var(--ink2); }
.task-title { font-size: 14px; font-weight: 500; color: var(--ink); line-height: 1.35; }
.task-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 5px; font-size: 12px; }
.task-wait { font-size: 11px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--line); color: var(--ink2); font-weight: 600; }
.task-origin { font-size: 11px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--accent); color: var(--accent); font-weight: 600; }
.task-wait.lime { background: var(--accent); border-color: var(--accent); color: #fff; }
.task-proj { font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--chip); color: var(--ink2); font-weight: 600; }
.status.doing { background: var(--busy); color: #fff; }
.status.todo { background: var(--chip); color: var(--ink2); }
.status.done { background: var(--chip); color: var(--ink2); opacity: 0.85; }
</style>
</head>
<body>
<header><h1>${DEFAULT_APP_TITLE}</h1><small id="stamp"></small></header>
<main id="main"></main>
<nav id="nav">
  <button data-tab="floor">Floor</button>
  <button data-tab="ask">Ask Me<span id="askBadge"></span></button>
  <button data-tab="results">Results<span id="resultsBadge"></span></button>
  <button data-tab="feedback">Feedback<span id="feedbackBadge"></span></button>
  <button data-tab="tasks">Tasks</button>
  <button data-tab="backlog">Backlog</button>
</nav>
<script>
(function () {
  var KEY = 'md-phone-token';
  var h = location.hash.replace(/^#/, '');
  if (h) { try { localStorage.setItem(KEY, h); } catch (e) {} history.replaceState(null, '', location.pathname + location.search); }
  var token = h || (function () { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } })();
  // The server stamps its build id here when it serves the page; the bundled string keeps the placeholder.
  var BUILD = '__PHONE_BUILD__';
  var RELOAD_KEY = 'phone-reloaded-for';
  var tab = 'floor', data = null, lastJson = '', open = {}, drafts = {}, errors = {}, picks = {}, notes = {}, backlogErrors = {}, backlogBusy = {}, dismissBusy = {}, mergeBusy = {};
  var tailOpen = Object.create(null), tails = Object.create(null);
  var modelUi = Object.create(null);
  var detailId = '', detail = null, detailError = '', detailReturnY = 0;
  var nodes = {}, next = {}, out = [];
  // Replies to asks are kept across a reload or a closed tab. secretField never calls setDraft, so no key is stored.
  var DRAFTS_KEY = 'md-phone-askDrafts';
  var draftMoves = 0;
  function savedDrafts() {
    var saved = {};
    try {
      var raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}') || {};
      Object.keys(raw).forEach(function (k) { if (k.indexOf('ans:') === 0 && raw[k] && typeof raw[k] === 'string') saved[k] = raw[k]; });
    } catch (e) {}
    return saved;
  }
  function setDraft(key, text) {
    drafts[key] = text;
    if (key.indexOf('ans:') !== 0) return;
    // The saved copy is re-read each time: a second open tab writes the same key.
    var saved = savedDrafts();
    if (text) saved[key] = text; else delete saved[key];
    try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(saved)); } catch (e) {}
  }
  drafts = savedDrafts();
  var main = document.getElementById('main');
  var PROJECT_KEY = 'md-phone-askProject';
  var project = (function () { try { return localStorage.getItem(PROJECT_KEY) || ''; } catch (e) { return ''; } })();
  function setProject(p) {
    project = p;
    try { if (p) localStorage.setItem(PROJECT_KEY, p); else localStorage.removeItem(PROJECT_KEY); } catch (e) {}
  }
  var ASK_SORT_KEY = 'md-phone-askSort';
  var askSortOrDefault = (${askSortOrDefault.toString()});
  var askSort = (function () { try { return askSortOrDefault(localStorage.getItem(ASK_SORT_KEY)); } catch (e) { return 'newest'; } })();
  function setAskSort(s) {
    askSort = askSortOrDefault(s);
    try { if (askSort !== 'newest') localStorage.setItem(ASK_SORT_KEY, askSort); else localStorage.removeItem(ASK_SORT_KEY); } catch (e) {}
  }
  var BACKLOG_PROJECT_KEY = 'md-phone-backlogProject';
  var backlogProject = (function () { try { return localStorage.getItem(BACKLOG_PROJECT_KEY) || ''; } catch (e) { return ''; } })();
  function setBacklogProject(p) {
    backlogProject = p;
    try { if (p) localStorage.setItem(BACKLOG_PROJECT_KEY, p); else localStorage.removeItem(BACKLOG_PROJECT_KEY); } catch (e) {}
  }

  var TASK_PROJECT_KEY = 'md-phone-taskProject';
  var TASK_STATUS_KEY = 'md-phone-taskStatus';
  var TASK_ASSIGNEE_KEY = 'md-phone-taskAssignee';
  var TASK_PAGE_KEY = 'md-phone-taskPage';
  var TASK_SORT_KEY = 'md-phone-taskSort';
  var TASK_SORT_DIR_KEY = 'md-phone-taskSortDir';
  var taskProject = (function () { try { return localStorage.getItem(TASK_PROJECT_KEY) || ''; } catch (e) { return ''; } })();
  var taskStatus = (function () { try { return localStorage.getItem(TASK_STATUS_KEY) || ''; } catch (e) { return ''; } })();
  var taskAssignee = (function () { try { return localStorage.getItem(TASK_ASSIGNEE_KEY) || ''; } catch (e) { return ''; } })();
  var taskPage = (function () { try { var p = parseInt(localStorage.getItem(TASK_PAGE_KEY) || '1', 10); return isNaN(p) || p < 1 ? 1 : p; } catch (e) { return 1; } })();
  var taskSort = (function () { try { var s = localStorage.getItem(TASK_SORT_KEY) || 'status'; return isTaskSort(s) ? s : 'status'; } catch (e) { return 'status'; } })();
  var taskSortDir = (function () { try { var d = localStorage.getItem(TASK_SORT_DIR_KEY) || 'desc'; return d === 'asc' ? 'asc' : 'desc'; } catch (e) { return 'desc'; } })();
  var TASK_PRIORITY_KEY = 'md-phone-taskPriority';
  var TASK_QUERY_KEY = 'md-phone-taskQuery';
  var TASK_WAITING_KEY = 'md-phone-taskWaiting';
  var WAITING_LABEL = { lime: 'Lime', card: 'Another card', worker: 'A worker', progress: 'In progress' };
  var DAILY_REVIEW_KIND = ${JSON.stringify(DAILY_REVIEW_KIND)};
  var DAILY_REVIEW_LABEL = ${JSON.stringify(DAILY_REVIEW_LABEL)};
  var taskWaiting = (function () { try { var v = localStorage.getItem(TASK_WAITING_KEY) || ''; return WAITING_LABEL[v] ? v : ''; } catch (e) { return ''; } })();
  var taskPriority = (function () { try { var v = localStorage.getItem(TASK_PRIORITY_KEY) || ''; return v === 'next' || v === 'high' || v === 'medium' || v === 'low' ? v : ''; } catch (e) { return ''; } })();
  var taskQuery = (function () { try { return localStorage.getItem(TASK_QUERY_KEY) || ''; } catch (e) { return ''; } })();
  var PAGE_SIZE = 20;
  var MERGE_BAR_CELLS = 10;

  function setTaskPage(p) {
    taskPage = p;
    try { if (p > 1) localStorage.setItem(TASK_PAGE_KEY, String(p)); else localStorage.removeItem(TASK_PAGE_KEY); } catch (e) {}
  }
  function isTaskSort(s) {
    return s === 'status' || s === 'started' || s === 'finished' || s === 'newest' || s === 'oldest';
  }
  function setTaskSort(s) {
    taskSort = isTaskSort(s) ? s : 'status';
    setTaskPage(1);
    try { if (taskSort !== 'status') localStorage.setItem(TASK_SORT_KEY, taskSort); else localStorage.removeItem(TASK_SORT_KEY); } catch (e) {}
  }
  function setTaskSortDir(d) {
    taskSortDir = d === 'asc' ? 'asc' : 'desc';
    setTaskPage(1);
    try { if (taskSortDir !== 'desc') localStorage.setItem(TASK_SORT_DIR_KEY, taskSortDir); else localStorage.removeItem(TASK_SORT_DIR_KEY); } catch (e) {}
  }
  function setTaskProject(p) {
    taskProject = p || '';
    setTaskPage(1);
    try { if (taskProject) localStorage.setItem(TASK_PROJECT_KEY, taskProject); else localStorage.removeItem(TASK_PROJECT_KEY); } catch (e) {}
  }
  function setTaskStatus(s) {
    taskStatus = s || '';
    setTaskPage(1);
    try { if (taskStatus) localStorage.setItem(TASK_STATUS_KEY, taskStatus); else localStorage.removeItem(TASK_STATUS_KEY); } catch (e) {}
  }
  function setTaskAssignee(a) {
    taskAssignee = a || '';
    setTaskPage(1);
    try { if (taskAssignee) localStorage.setItem(TASK_ASSIGNEE_KEY, taskAssignee); else localStorage.removeItem(TASK_ASSIGNEE_KEY); } catch (e) {}
  }
  function setTaskPriority(p) {
    taskPriority = p === 'next' || p === 'high' || p === 'medium' || p === 'low' ? p : '';
    setTaskPage(1);
    try { if (taskPriority) localStorage.setItem(TASK_PRIORITY_KEY, taskPriority); else localStorage.removeItem(TASK_PRIORITY_KEY); } catch (e) {}
  }
  function setTaskWaiting(w) {
    taskWaiting = WAITING_LABEL[w] ? w : '';
    setTaskPage(1);
    try { if (taskWaiting) localStorage.setItem(TASK_WAITING_KEY, taskWaiting); else localStorage.removeItem(TASK_WAITING_KEY); } catch (e) {}
  }
  function setTaskQuery(q) {
    taskQuery = q || '';
    setTaskPage(1);
    try { if (taskQuery) localStorage.setItem(TASK_QUERY_KEY, taskQuery); else localStorage.removeItem(TASK_QUERY_KEY); } catch (e) {}
  }
  function clearTaskFilters() {
    setTaskProject('');
    setTaskStatus('');
    setTaskAssignee('');
    setTaskPriority('');
    setTaskWaiting('');
    setTaskQuery('');
    setTaskPage(1);
  }

  var urlParams = (function () {
    try { return new URLSearchParams(location.search); } catch (e) { return null; }
  })();
  if (urlParams) {
    var initialTab = urlParams.get('tab');
    if (initialTab && ['floor', 'ask', 'results', 'feedback', 'tasks', 'backlog'].indexOf(initialTab) !== -1) tab = initialTab;
    if (urlParams.has('project')) setTaskProject(urlParams.get('project') || '');
    if (urlParams.has('askSort')) setAskSort(urlParams.get('askSort') || 'newest');
    if (urlParams.has('status')) setTaskStatus(urlParams.get('status') || '');
    if (urlParams.has('assignee')) setTaskAssignee(urlParams.get('assignee') || '');
    if (urlParams.has('waiting')) setTaskWaiting(urlParams.get('waiting') || '');
    if (urlParams.has('page')) setTaskPage(parseInt(urlParams.get('page') || '1', 10) || 1);
  }
  function nameFor(id) {
    if (!id) return '';
    if (data && data.agents) {
      for (var i = 0; i < data.agents.length; i++) {
        if (data.agents[i].id === id) return data.agents[i].name;
      }
    }
    return id;
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: Object.assign({ Authorization: 'Bearer ' + token }, body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) { if (r.status === 401) throw new Error('auth'); if (r.status === 404) throw new Error('stale'); return r.json(); });
  }
  var compareByDate = (${compareByDate.toString()});
  var ASK_SORTS = ${JSON.stringify(ASK_SORTS.map((id) => ({ id, label: SORT_LABELS[id] })))};
  var parseMarkdown = (${parsePhoneMarkdown.toString()});
  var phoneMediaNode = (${phoneMediaNode.toString()});
  function spanNode(s) {
    if (s.kind === 'br') return el('br');
    if (s.kind === 'b') return el('strong', null, s.text);
    if (s.kind === 'code') return el('code', null, s.text);
    if (s.kind === 'img') return phoneMediaNode(s, document, '/api/file?p=' + encodeURIComponent(s.src) + '&t=' + encodeURIComponent(token));
    if (s.kind === 'video') {
      var v = el('video');
      v.controls = true;
      v.muted = true;
      v.playsInline = true;
      v.preload = 'metadata';
      v.setAttribute('aria-label', s.alt);
      v.src = '/api/file?p=' + encodeURIComponent(s.src) + '&t=' + encodeURIComponent(token);
      return v;
    }
    if (s.kind === 'audio') {
      var au = el('audio');
      au.controls = true;
      au.preload = 'metadata';
      au.setAttribute('aria-label', s.alt);
      au.src = '/api/file?p=' + encodeURIComponent(s.src) + '&t=' + encodeURIComponent(token);
      return au;
    }
    return document.createTextNode(s.text);
  }
  function titleLink(cls, id, text) {
    var t = el('div', cls + ' tlink', text);
    t.setAttribute('role', 'button');
    t.tabIndex = 0;
    t.onclick = function () { openDetail(id); };
    return t;
  }
  function openDetail(id) {
    detailReturnY = window.scrollY;
    detailId = id; detail = null; detailError = '';
    render();
    window.scrollTo(0, 0);
    loadDetail();
  }
  function closeDetail() {
    detailId = ''; detail = null; detailError = '';
    render();
    window.scrollTo(0, detailReturnY);
  }
  function loadDetail() {
    var id = detailId;
    if (!id) return;
    api('/api/task?id=' + encodeURIComponent(id)).then(function (r) {
      if (detailId !== id) return;
      if (r && r.ok) { detail = r.task; detailError = ''; } else { detailError = (r && r.error) || 'Could not load this card.'; }
      render();
    }).catch(function () { if (detailId === id) { detailError = 'Could not load this card.'; render(); } });
  }
  function fmtWhen(iso) {
    var ms = Date.parse(iso || '');
    if (isNaN(ms)) return '';
    return new Date(ms).toLocaleString() + ' (' + sinceText(Date.now() - ms) + ' ago)';
  }
  function fmtShortDate(iso) {
    var ms = Date.parse(iso || '');
    if (isNaN(ms)) return '';
    var d = new Date(ms);
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return months[d.getMonth()] + ' ' + d.getDate() + ' (' + sinceText(Date.now() - ms) + ' ago)';
  }
  function sinceText(diff) {
    var m = Math.floor(Math.max(0, diff) / 60000);
    if (m < 1) return 'under 1m';
    if (m < 60) return m + 'm';
    if (m < 2880) return Math.floor(m / 60) + 'h';
    return Math.floor(m / 1440) + 'd';
  }
  var prioBusy = false, prioError = '';
  // Touch-sized priority picker (same four levels and effect as the desktop's).
  function prioPicker(t) {
    var box = el('div', 'prioPicker');
    box.appendChild(el('h2', null, 'Priority'));
    var row = el('div', 'pchips');
    ['next', 'high', 'medium', 'low'].forEach(function (lv) {
      var b = el('button', 'pchip' + ((t.priorityLevel || 'medium') === lv ? ' on' : ''), PRIORITY_LABEL[lv]);
      b.style.minHeight = '44px';
      b.disabled = prioBusy;
      b.onclick = function () {
        if (prioBusy || (t.priorityLevel || 'medium') === lv) return;
        prioBusy = true; prioError = ''; render();
        api('/api/priority', { id: t.id, priority: lv }).then(function (r) {
          prioBusy = false;
          if (r && r.ok) loadDetail(); else { prioError = (r && r.error) || 'Could not change priority.'; render(); }
        }).catch(function () { prioBusy = false; prioError = 'Could not change priority.'; render(); });
      };
      row.appendChild(b);
    });
    box.appendChild(row);
    if (prioError) box.appendChild(el('p', 'err', prioError));
    return box;
  }
  function renderDetail() {
    put('d:back', function () {
      var b = el('button', 'pchip back', '\u2190 Back');
      b.onclick = closeDetail;
      return b;
    });
    if (detailError) { put('d:err:' + detailError, function () { return el('p', 'err', detailError); }); return; }
    if (!detail) { put('d:loading', function () { return el('p', 'muted', 'Loading...'); }); return; }
    var t = detail;
    put('d:card:' + JSON.stringify([t, prioBusy, prioError]), function () {
      var c = el('div', 'card');
      c.appendChild(el('div', 'name', t.title || t.id));
      var meta = el('div', 'task-meta');
      meta.appendChild(el('span', 'status ' + (t.status || 'todo'), t.status || 'todo'));
      if (t.project) meta.appendChild(el('span', 'task-proj', t.project));
      if (t.assignee) meta.appendChild(el('span', 'muted', '@' + nameFor(t.assignee)));
      c.appendChild(meta);
      c.appendChild(el('div', 'muted', t.id));
      var when = [];
      if (t.createdAt) when.push('Created ' + fmtWhen(t.createdAt));
      if (t.startedAt) when.push('Started ' + fmtWhen(t.startedAt));
      if (t.doneAt) when.push('Finished ' + fmtWhen(t.doneAt));
      if (t.updatedAt) when.push('Updated ' + fmtWhen(t.updatedAt));
      if (t.backloggedAt) when.push('Shelved ' + fmtWhen(t.backloggedAt));
      if (when.length) c.appendChild(el('div', 'muted', when.join(' \u00b7 ')));
      c.appendChild(prioPicker(t));
      if (t.description) { c.appendChild(el('h2', null, 'Description')); c.appendChild(questionNode(t.description)); }
      if (t.models) c.appendChild(el('div', 'muted', 'Models: ' + t.models));
      if (t.focus) { var fo = el('div', 'muted', 'Focused: ' + t.focus + (t.focusByModel ? ' (' + t.focusByModel.split(String.fromCharCode(10)).join(', ') + ')' : '')); c.appendChild(fo); }
      (t.relations || []).forEach(function (line) { c.appendChild(el('div', 'muted', line)); });
      if (t.dependsOn && t.dependsOn.length) {
        c.appendChild(el('h2', null, 'Waits on'));
        t.dependsOn.forEach(function (d) { c.appendChild(titleLink('muted', d.id, d.title)); });
      }
      if (t.qa && t.qa.length) {
        c.appendChild(el('h2', null, 'Questions'));
        t.qa.slice().reverse().forEach(function (e) {
          var box = el('div', 'qa' + (e.dismissed ? ' dismissed' : ''));
          box.appendChild(questionNode(e.q));
          if (e.code) box.appendChild(codeNode({ id: t.id, q: e.q, code: e.code }));
          if (e.a) { box.appendChild(el('div', 'name', 'Answer')); box.appendChild(questionNode(e.a)); }
          else if (e.dismissed) box.appendChild(el('div', 'muted', 'Dismissed'));
          else box.appendChild(el('div', 'muted', 'Open'));
          var w = fmtWhen(e.answeredAt || e.askedAt);
          if (w) box.appendChild(el('div', 'muted', w));
          c.appendChild(box);
        });
      }
      if (t.result) { c.appendChild(el('h2', null, 'Result')); c.appendChild(questionNode(t.result)); }
      if (t.notes) { c.appendChild(el('h2', null, 'Notes')); c.appendChild(el('div', 'notes', t.notes)); }
      return c;
    });
  }
  // Every render reuses the node a key built last time, so a poll that changed something
  // else leaves a card, its videos (still playing) and its images (still sized) in place.
  // A key must therefore name everything its node shows.
  function put(key, build) {
    var n = nodes[key] || build();
    next[key] = n;
    out.push(n);
    return n;
  }
  function questionNode(text) {
    var box = el('div', 'q'), list = null;
    parseMarkdown(text).forEach(function (b) {
      var node;
      if (b.kind === 'li') {
        if (!list) { list = el('ul'); box.appendChild(list); }
        node = el('li', b.ordered ? 'num' : null);
        list.appendChild(node);
      } else {
        list = null;
        node = el(b.kind === 'h' ? 'h3' : b.kind === 'pre' ? 'pre' : 'p');
        box.appendChild(node);
      }
      b.spans.forEach(function (s) { node.appendChild(spanNode(s)); });
    });
    return box;
  }
  function composer(key, placeholder, onSend, sendLabel, allowEmpty) {
    var wrap = el('div');
    var ta = el('textarea');
    ta.placeholder = placeholder;
    ta.dataset.key = key;
    ta.value = drafts[key] || '';
    ta.oninput = function () { setDraft(key, ta.value); };
    var b = el('button', 'send', sendLabel || 'Send');
    b.onclick = function () {
      var text = ta.value.trim();
      if (!text && !allowEmpty) return;
      b.disabled = true;
      onSend(text).then(function (r) {
        if (r && r.ok) {
          // Text typed while the send was in flight was not sent, so it stays.
          if ((drafts[key] || '').trim() === text) { setDraft(key, ''); ta.value = ''; }
          errors[key] = ''; b.disabled = false; refresh();
        }
        else { errors[key] = (r && r.error) || 'Not sent'; render(); }
      }).catch(function () { errors[key] = 'Not sent'; render(); });
    };
    wrap.appendChild(ta);
    wrap.appendChild(b);
    if (errors[key]) wrap.appendChild(el('div', 'err', errors[key]));
    return wrap;
  }

  // A key field: masked, never kept as a draft, sent only to /api/secret.
  function secretField(q) {
    var key = 'ans:' + q.id + ':' + q.q;
    var wrap = el('div');
    var input = el('input');
    input.type = 'password';
    input.autocomplete = 'off';
    input.placeholder = 'Paste the key here';
    input.setAttribute('aria-label', 'Key');
    var b = el('button', 'send', 'Save');
    b.onclick = function () {
      var value = input.value.trim();
      if (!value) { errors[key] = 'Paste the key first'; render(); return; }
      b.disabled = true;
      api('/api/secret', { taskId: q.id, q: q.q, value: value }).then(function (r) {
        input.value = '';
        if (r && r.ok) { errors[key] = ''; b.disabled = false; refresh(); }
        else { errors[key] = (r && r.error) || 'Not saved'; render(); }
      }).catch(function () { input.value = ''; errors[key] = 'Not saved'; render(); });
    };
    wrap.appendChild(input);
    wrap.appendChild(b);
    if (errors[key]) wrap.appendChild(el('div', 'err', errors[key]));
    return wrap;
  }

  function limitSegmentNode(seg) {
    var s = el('span', 'lseg');
    var pct = Math.round(seg.percent);
    var cls = pct >= 90 ? 'ldanger' : pct >= 75 ? 'lwarn' : 'lok';
    s.appendChild(el('span', cls, seg.label + ' ' + pct + '%'));
    if (seg.reset) {
      s.appendChild(el('span', 'lreset', ' (' + seg.reset + ')'));
      s.title = 'resets in ' + seg.reset;
    }
    return s;
  }

  function limitsNode(limits) {
    var wrap = el('div', 'limits');
    limits.forEach(function (lim) {
      var chip = el('div', 'lchip');
      chip.appendChild(el('span', 'ltag', lim.label));
      if (lim.segments) {
        lim.segments.forEach(function (seg, i) {
          if (i > 0) chip.appendChild(el('span', 'lsep', '·'));
          chip.appendChild(limitSegmentNode(seg));
        });
      }
      if (lim.pools) {
        lim.pools.forEach(function (p, pi) {
          if (pi > 0) chip.appendChild(el('span', 'lbar', '|'));
          var poolSpan = el('span', 'lpool');
          poolSpan.appendChild(el('span', 'ltag', p.label));
          p.segments.forEach(function (seg, si) {
            if (si > 0) poolSpan.appendChild(el('span', 'lsep', '·'));
            poolSpan.appendChild(limitSegmentNode(seg));
          });
          chip.appendChild(poolSpan);
        });
      }
      if (lim.reserved) chip.appendChild(el('span', 'lres', 'reserved: ' + lim.reserved.join('; ')));
      wrap.appendChild(chip);
    });
    return wrap;
  }

  function renderFloor() {
    if (!data.live) put('f:wait', function () { return el('p', 'muted', 'Waiting for the app to publish agent state...'); });
    if (data.limits && data.limits.length) {
      put('f:limits:' + JSON.stringify(data.limits), function () { return limitsNode(data.limits); });
    }
    data.agents.slice().sort(function (a, b) { return (b.isGod ? 1 : 0) - (a.isGod ? 1 : 0); }).forEach(function (a) {
      // lastOutputAt moves every poll; it only feeds the age text, which tickAges refreshes in place.
      var stable = Object.assign({}, a); delete stable.lastOutputAt;
      put('f:' + JSON.stringify([stable, !!open[a.id], !!tailOpen[a.id], tails[a.id] || null, modelUi[a.id] || null, errors['msg:' + a.id] || '', errors['model:' + a.id] || '', errors['pin:' + a.id] || '', errors['jobs:' + a.id] || '']), function () { return agentCard(a); });
    });
    put('f:restart:' + JSON.stringify([data.restartPending || null, errors['restart'] || '']), function () { return restartNode(data.restartPending || null, errors['restart'] || ''); });
  }
  function restartNode(state, err) {
    var box = el('div', 'card');
    if (state) {
      var shut = state.kind === 'shutdown';
      box.appendChild(el('div', 'name', shut ? 'Shutdown pending' : 'Restart pending'));
      box.appendChild(el('div', 'muted', state.hold + ' ' + state.status));
      if (!state.firedAt) {
        var stop = el('button', 'tailbtn', shut ? 'Cancel shutdown' : 'Cancel restart');
        stop.onclick = function () { setRestart(false, null); };
        box.appendChild(stop);
      }
    } else {
      var again = el('button', 'tailbtn', 'Restart when idle');
      again.onclick = function () {
        if (!confirm('Restart Camp once no agent is working? New work is held until then, and Camp relaunches on the current build.')) return;
        setRestart(true, 'restart');
      };
      box.appendChild(again);
      var go = el('button', 'tailbtn', 'Shut down when idle');
      go.onclick = function () {
        if (!confirm('Shut Camp down once no agent is working? A running merge test ends first, then new work is held. Camp quits instead of restarting.')) return;
        setRestart(true, 'shutdown');
      };
      box.appendChild(go);
    }
    if (err) box.appendChild(el('div', 'muted', err));
    return box;
  }
  function setMergeOnly(on) {
    api('/api/merge-only', { on: on }).then(function () { refresh(); }).catch(function () { refresh(); });
  }
  // The focus select keeps its node while Lime is choosing: a rebuilt select closes its open picker.
  var focusKey = '', focusSel = null, focusRev = 0;
  function putProjectFocus() {
    var state = data.projectFocus || null;
    var key = 't:focus:' + JSON.stringify([state, errors.projectFocus || '', focusRev]);
    if (focusSel && document.activeElement === focusSel && nodes[focusKey]) {
      if (key !== focusKey) lastJson = '';  // drawn by the next poll after the select is left
      key = focusKey;
    }
    focusKey = key;
    put(key, function () { return projectFocusNode(state, errors.projectFocus || ''); });
  }
  function projectFocusNode(state, err) {
    var box = el('div', 'focusbox');
    var label = el('label', null, 'Project focus');
    var sel = el('select');
    sel.dataset.key = 'project-focus';
    sel.setAttribute('aria-label', 'Project focus');
    function option(value, text) {
      var o = el('option', null, text);
      o.value = value;
      sel.appendChild(o);
    }
    if (!state) { option('', 'Loading...'); sel.disabled = true; }
    else {
      option('', 'No focus');
      state.projects.forEach(function (p) { option(p, p); });
      sel.value = state.focus || '';
    }
    sel.onchange = function () { setProjectFocus(sel, sel.value || null); };
    focusSel = sel;
    box.appendChild(label);
    box.appendChild(sel);
    box.appendChild(el('div', 'muted', "The pool starts this project's cards first."));
    if (err || (state && state.note)) box.appendChild(el('div', 'err', err || state.note));
    return box;
  }
  function setProjectFocus(sel, project) {
    sel.blur();
    // A new node each time, so a refused choice goes back to the saved value even when the error repeats.
    function done(err) {
      errors.projectFocus = err;
      if (!err && data.projectFocus) { data.projectFocus.focus = project; delete data.projectFocus.note; }
      focusRev++; lastJson = '';
      render(); refresh();
    }
    api('/api/project-focus', { project: project }).then(function (r) {
      done(r && r.ok ? '' : ((r && r.error) || 'Focus not changed'));
    }).catch(function () { done('Focus not changed'); });
  }
  var switchesOpen = false;
  function putProjectSwitches() {
    var state = data.projectSwitches || null;
    if (!state) return;
    put('t:switches:' + JSON.stringify([state, errors.projectSwitches || '', switchesOpen]), function () { return projectSwitchesNode(state, errors.projectSwitches || ''); });
  }
  function projectSwitchesNode(state, err) {
    var box = el('details', 'focusbox');
    box.open = switchesOpen;
    box.ontoggle = function () { switchesOpen = box.open; };
    var on = state.projects.filter(function (p) { return state.off.indexOf(p) < 0; }).length;
    var summary = state.holdAll ? 'Projects: none on' : on === state.projects.length ? 'Projects: all on' : 'Projects: ' + on + ' of ' + state.projects.length + ' on';
    box.appendChild(el('summary', null, summary));
    var all = el('button', 'tailbtn', 'All on');
    all.onclick = function () { setProjectSwitch({ allOn: true }); };
    box.appendChild(all);
    state.projects.forEach(function (p) {
      var row = el('div', 'row');
      var label = el('label');
      var sw = el('input');
      sw.type = 'checkbox';
      sw.setAttribute('role', 'switch');
      sw.checked = !state.holdAll && state.off.indexOf(p) < 0;
      sw.disabled = !!state.holdAll;
      sw.onchange = function () { setProjectSwitch({ project: p, on: sw.checked }); };
      label.appendChild(sw);
      label.appendChild(el('span', null, ' ' + p));
      var only = el('button', 'tailbtn', 'Only this one');
      only.onclick = function () { setProjectSwitch({ only: p }); };
      row.appendChild(label);
      row.appendChild(only);
      box.appendChild(row);
    });
    if (err || state.fault) box.appendChild(el('div', 'err', err || state.fault));
    return box;
  }
  function setProjectSwitch(change) {
    function done(err) { errors.projectSwitches = err; lastJson = ''; render(); refresh(); }
    api('/api/project-switch', change).then(function (r) {
      done(r && r.ok ? '' : ((r && r.error) || 'Switch not changed'));
    }).catch(function () { done('Switch not changed'); });
  }
  function setRestart(on, kind) {
    api('/api/restart-pending', on ? { on: true, kind: kind } : { on: false }).then(function (r) {
      errors['restart'] = r && r.ok ? '' : ((r && r.error) || 'Not changed');
      render();
      refresh();
    }).catch(function () { errors['restart'] = 'Not changed'; render(); });
  }
  function agentCard(a) {
    var c = el('div', 'card');
    var r = el('div', 'row');
    r.appendChild(el('span', 'name', a.name + (a.isGod ? ' (orchestrator)' : '')));
    if (a.model) r.appendChild(el('span', 'model', a.model));
    r.appendChild(el('span', 'status ' + a.status, a.status));
    c.appendChild(r);
    if (a.card) c.appendChild(el('div', 'muted cardline', a.card.label));
    if (a.action && a.action !== 'idle') c.appendChild(el('div', 'action live', a.action));
    if (a.progress) c.appendChild(el('div', 'muted', a.progress));
    if (a.actionSince || a.lastOutputAt) {
      var age = el('div', 'age');
      if (a.action && a.action !== 'idle' && a.actionSince) age.dataset.since = String(a.actionSince);
      if (a.lastOutputAt) age.dataset.out = String(a.lastOutputAt);
      age.textContent = ageText(age);
      c.appendChild(age);
    }
    if (a.usage7dLine) c.appendChild(el('div', 'muted', a.usage7dLine));
    if (a.jobs && a.jobs.length) {
      var firstJob = a.jobs[0];
      var jStopped = a.jobs.filter(function (j) { return j.stopped; }).length;
      var jRunning = a.jobs.length - jStopped;
      var jNoun = function (n) { return n === 1 ? '1 job' : n + ' jobs'; };
      var jCount = jStopped === 0 ? jNoun(a.jobs.length) + ' running'
        : jRunning === 0 ? jNoun(a.jobs.length) + ' stopped'
        : jNoun(jRunning) + ' running, ' + jStopped + ' stopped';
      var jLabel = jCount + (firstJob && firstJob.label ? ': ' + firstJob.label : '');
      c.appendChild(el('div', 'muted', jLabel));
      var cb = el('button', 'tailbtn', 'Clear jobs');
      cb.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        cb.disabled = true;
        api('/api/clear-jobs', { agentId: a.id }).then(function (r) {
          errors['jobs:' + a.id] = r && r.ok ? '' : ((r && r.error) || 'Could not clear jobs.');
          refresh();
        }).catch(function () { errors['jobs:' + a.id] = 'Could not clear jobs.'; render(); });
      };
      c.appendChild(cb);
    }
    if (a.jobNotice) {
      var nCmd = a.jobNotice.command || ('pid ' + (a.jobNotice.pids && a.jobNotice.pids[0] || '?'));
      c.appendChild(el('div', 'err', 'Runaway job killed: ' + nCmd));
    }
    if (errors['jobs:' + a.id]) c.appendChild(el('div', 'err', errors['jobs:' + a.id]));
    c.onclick = function (ev) { if (ev.target.tagName === 'TEXTAREA' || ev.target.tagName === 'BUTTON' || ev.target.tagName === 'SELECT' || (ev.target.className === 'tail')) return; open[a.id] = !open[a.id]; render(); };
    if (open[a.id]) {
      var reply = a.lastReply ? el('div', 'reply', a.lastReply) : el('div', 'muted', 'No reply yet this session.');
      if (a.lastReply) reply.dataset.agentId = a.id;
      c.appendChild(reply);
      // A headless (Agent SDK) worker has no terminal, so there is no output to show.
      if (!a.headless) {
        var tb = el('button', 'tailbtn', tailOpen[a.id] ? 'Hide output' : 'Show output');
        tb.onclick = function () {
          tailOpen[a.id] = !tailOpen[a.id];
          if (tailOpen[a.id]) loadTail(a.id); else render();
        };
        c.appendChild(tb);
      }
      if (tailOpen[a.id] && !a.headless) {
        var t = tails[a.id];
        if (!t) c.appendChild(el('div', 'muted', 'Loading output...'));
        else if (t.error) c.appendChild(el('div', 'err', t.error));
        else {
          var pre = el('div', 'tail', (t.truncated ? '[older output not shown]\\n' : '') + (t.lines.length ? t.lines.join('\\n') : '(no output yet)'));
          pre.dataset.agentId = a.id;
          c.appendChild(pre);
        }
      }
      c.appendChild(tierBox(a));
      c.appendChild(modelPicker(a));
      c.appendChild(composer('msg:' + a.id, 'Message ' + a.name + '...', function (text) {
        return api('/api/message', { agentId: a.id, text: text });
      }));
    }
    return c;
  }
  function tierBox(a) {
    var box = el('div', 'modelbox');
    if (a.tier) box.appendChild(el('div', 'muted', 'Tier: ' + a.tier));
    if (!a.pin) return box;
    box.appendChild(el('div', 'muted wrap', 'Pin: ' + a.pin.label + (a.pin.unused ? ' (not used: ' + a.pin.unused + ')' : '')));
    if (errors['pin:' + a.id]) box.appendChild(el('div', 'err', errors['pin:' + a.id]));
    var clear = el('button', 'tailbtn', 'Clear pin');
    clear.onclick = function () {
      delete errors['pin:' + a.id];
      api('/api/clear-pin', { id: a.id }).then(function (r) {
        if (!(r && r.ok)) errors['pin:' + a.id] = (r && r.error) || 'Could not clear the pin.';
        refresh();
      }).catch(function () { errors['pin:' + a.id] = 'Could not clear the pin.'; render(); });
    };
    box.appendChild(clear);
    return box;
  }
  // Model switch: pick, confirm "current -> new", then show pending until the agent restarts.
  function modelPicker(a) {
    var box = el('div', 'modelbox');
    var ui = modelUi[a.id] || null;
    if (a.switching) {
      box.appendChild(el('div', 'muted', 'Switching to ' + a.switching.to + ' (' + a.switching.state + ')...'));
      return box;
    }
    if (errors['model:' + a.id]) box.appendChild(el('div', 'err', errors['model:' + a.id]));
    if (!ui) {
      var open_ = el('button', 'tailbtn', 'Change model');
      open_.onclick = function () {
        modelUi[a.id] = { loading: true };
        render();
        api('/api/agent-model?id=' + encodeURIComponent(a.id)).then(function (r) {
          modelUi[a.id] = r && r.ok ? { info: r, pick: -1 } : null;
          if (!(r && r.ok)) errors['model:' + a.id] = (r && r.error) || 'Could not load models.';
          render();
        }).catch(function () { modelUi[a.id] = null; errors['model:' + a.id] = 'Could not load models.'; render(); });
      };
      box.appendChild(open_);
      return box;
    }
    if (ui.loading) { box.appendChild(el('div', 'muted', 'Loading models...')); return box; }
    var cur = ui.info.current;
    var choices = ui.info.choices;
    if (ui.confirm) {
      var next_ = choices[ui.pick];
      box.appendChild(el('div', 'reply', cur.label + ' \\u2192 ' + next_.label));
      box.appendChild(el('div', 'muted', (a.isGod ? 'This restarts the Boss. ' : '') + 'The agent restarts on the new model once its terminal is quiet and keeps its card and work.'));
      var yes = el('button', 'tailbtn', a.isGod ? 'Confirm: restart the Boss' : 'Confirm switch');
      yes.onclick = function () {
        yes.disabled = true;
        api('/api/agent-model', { id: a.id, provider: next_.provider, model: next_.model, confirmBoss: !!a.isGod }).then(function (r) {
          modelUi[a.id] = null;
          errors['model:' + a.id] = r && r.ok ? '' : ((r && r.error) || 'Not switched');
          refresh();
        }).catch(function () { modelUi[a.id] = null; errors['model:' + a.id] = 'Not switched'; render(); });
      };
      var no = el('button', 'tailbtn', 'Cancel');
      no.onclick = function () { ui.confirm = false; render(); };
      box.appendChild(yes);
      box.appendChild(no);
      return box;
    }
    var sel = el('select');
    sel.appendChild(el('option', null, 'Switch to...'));
    choices.forEach(function (ch, i) {
      var same = ch.provider === cur.provider && (ch.model || '') === (cur.model || '');
      var o = el('option', null, ch.label + (same ? ' (current)' : ''));
      o.value = String(i);
      o.disabled = same;
      sel.appendChild(o);
    });
    sel.onchange = function () { ui.pick = sel.value === '' || sel.selectedIndex === 0 ? -1 : Number(sel.value); render(); };
    box.appendChild(sel);
    var go = el('button', 'tailbtn', 'Review switch');
    go.disabled = ui.pick < 0;
    go.onclick = function () { ui.confirm = true; render(); };
    var cancel = el('button', 'tailbtn', 'Cancel');
    cancel.onclick = function () { modelUi[a.id] = null; render(); };
    box.appendChild(go);
    box.appendChild(cancel);
    if (ui.pick >= 0) sel.value = String(ui.pick);
    return box;
  }
  function ago(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }
  function ageText(n) {
    var now = Date.now(), parts = [];
    if (n.dataset.since) parts.push('for ' + ago(now - Number(n.dataset.since)));
    if (n.dataset.out) parts.push('last output ' + ago(now - Number(n.dataset.out)) + ' ago');
    return parts.join(' / ');
  }
  function tickAges() {
    document.querySelectorAll('.age').forEach(function (n) { n.textContent = ageText(n); });
  }
  // A headless (Agent SDK) row has no terminal, so its output is never requested.
  function headlessId(id) {
    return !!(data && data.agents && data.agents.some(function (a) { return a.id === id && a.headless; }));
  }
  function loadTail(id) {
    if (headlessId(id)) return;
    api('/api/transcript?id=' + encodeURIComponent(id)).then(function (r) {
      var next_ = r && r.ok ? { lines: r.lines, truncated: !!r.truncated } : { error: (r && r.error) || 'Could not load output.' };
      if (JSON.stringify(tails[id]) === JSON.stringify(next_)) return;
      tails[id] = next_;
      render();
    }).catch(function () { tails[id] = { error: 'Could not load output.' }; render(); });
  }
  // Real projects only (the server blanks any other), busiest first.
  function projectCounts(asks) {
    var counts = {};
    asks.forEach(function (q) { if (q.project) counts[q.project] = (counts[q.project] || 0) + 1; });
    return Object.keys(counts).map(function (p) { return { project: p, count: counts[p] }; }).sort(function (a, b) {
      return b.count - a.count || a.project.localeCompare(b.project);
    });
  }
  function chip(label, count, on, p, set) {
    var b = el('button', 'pchip' + (on ? ' on' : ''), label + ' ' + count);
    b.onclick = function () { (set || setProject)(p); render(); };
    return b;
  }
  function askDraftKey(q) { return 'ans:' + q.id + ':' + q.q; }
  // Saved replies whose question has no box on this page any more: it was replaced, dismissed or closed.
  function unsentReplies() {
    var asks = (data && data.asks) || [];
    var live = {};
    asks.forEach(function (q) { if (!q.secret) live[askDraftKey(q)] = true; });
    return Object.keys(drafts).filter(function (k) {
      return k.indexOf('ans:') === 0 && (drafts[k] || '').trim() && !live[k];
    }).map(function (k) {
      // A card's asks arrive oldest first and the phone answers only the last, so no older one is a place to move a reply.
      var newest = asks.filter(function (q) { return k.indexOf('ans:' + q.id + ':') === 0; }).pop();
      var at = k.indexOf(':', 4);
      return { key: k, q: newest ? k.slice(('ans:' + newest.id + ':').length) : k.slice(at + 1), title: newest ? newest.title : k.slice(4, at), text: drafts[k], current: newest && !newest.secret ? newest : null };
    });
  }
  function unsentCard(u) {
    var c = el('div', 'card unsent');
    c.appendChild(el('div', 'name', 'Unsent reply'));
    c.appendChild(el('div', 'muted', u.title));
    c.appendChild(questionNode(u.q));
    c.appendChild(el('div', 'notes', u.text));
    var row = el('div', 'btnrow');
    if (u.current) {
      var move = el('button', 'pchip', 'Move to the current question');
      move.onclick = function () {
        var to = askDraftKey(u.current), nl = String.fromCharCode(10);
        setDraft(to, (drafts[to] || '').trim() ? drafts[to] + nl + nl + u.text : u.text);
        setDraft(u.key, '');
        draftMoves++;
        render();
      };
      row.appendChild(move);
    }
    var discard = el('button', 'pchip', 'Discard');
    discard.onclick = function () {
      if (!window.confirm('Discard this unsent reply? It cannot be recovered.')) return;
      setDraft(u.key, '');
      render();
    };
    row.appendChild(discard);
    c.appendChild(row);
    return c;
  }
  function renderAsk() {
    unsentReplies().forEach(function (u) {
      put('a:unsent:' + JSON.stringify(u), function () { return unsentCard(u); });
    });
    if (!data.asks.length) { put('a:none', function () { return el('p', 'muted', 'Nothing is waiting on you.'); }); return; }
    var projects = projectCounts(data.asks);
    // A saved chip whose project has no asks is stale: show everything rather than hide every ask.
    var active = projects.some(function (p) { return p.project === project; }) ? project : '';
    if (projects.length > 1) put('a:chips:' + JSON.stringify([projects, active, data.asks.length]), function () {
      var bar = el('div', 'pchips');
      bar.appendChild(chip('All', data.asks.length, !active, ''));
      projects.forEach(function (p) { bar.appendChild(chip(p.project, p.count, active === p.project, p.project)); });
      return bar;
    });
    put('a:sort:' + askSort, function () {
      var sortRow = el('div', 'tsort-row');
      sortRow.style.marginBottom = '10px';
      sortRow.appendChild(el('span', 'tsort-label', 'Sort:'));
      ASK_SORTS.forEach(function (opt) {
        var sb = el('button', 'tsort-btn asort-btn' + (askSort === opt.id ? ' on' : ''), opt.label);
        sb.dataset.sort = opt.id;
        sb.onclick = function () { setAskSort(opt.id); render(); };
        sortRow.appendChild(sb);
      });
      return sortRow;
    });
    var shown = (active ? data.asks.filter(function (q) { return q.project === active; }) : data.asks)
      .slice()
      .sort(function (a, b) {
        // Priority comes ordered from the server, by card; the sort is stable, so a card's asks stay oldest first.
        if (askSort === 'priority') return data.askOrder.indexOf(a.id) - data.askOrder.indexOf(b.id);
        return compareByDate(a.askedAt, b.askedAt, askSort);
      });
    shown.forEach(function (q) {
      // The score moves with other cards and the clock. A rebuild would lose a pasted key, so it is written onto the reused node.
      var shape = Object.assign({}, q, { prio: !!q.prio });
      var node = put('a:' + JSON.stringify([shape, fmtWhen(q.askedAt), errors['ans:' + q.id + ':' + q.q] || '', errors['bl:' + q.id] || '', draftMoves]), function () { return askCard(q); });
      if (q.prio) showPrio(node, q);
    });
  }
  // Which result row has an action box open: 'reply' | 'followup' | 'reopen', by cardId|at.
  var resultOpen = {};
  function resultRowKey(r) { return r.cardId + '|' + r.at; }
  function resultActions(r) {
    var k = resultRowKey(r);
    var wrap = el('div');
    var row = el('div', 'btnrow');
    var kinds = [['reopen', 'Reopen'], ['followup', 'Make follow-up card'], ['reply', 'Reply']];
    kinds.forEach(function (kd) {
      var b = el('button', 'pchip' + (resultOpen[k] === kd[0] ? ' on' : ''), kd[1]);
      b.onclick = function () { resultOpen[k] = resultOpen[k] === kd[0] ? '' : kd[0]; render(); };
      row.appendChild(b);
    });
    wrap.appendChild(row);
    var kind = resultOpen[k];
    if (kind) {
      var path = kind === 'reopen' ? '/api/results/reopen' : kind === 'reply' ? '/api/results/reply' : '/api/results/follow-up';
      var hint = kind === 'reopen' ? 'Why reopen? (optional)' : kind === 'reply' ? 'Reply to the worker and the Boss' : 'What should the follow-up card do?';
      var key = 'res:' + kind + ':' + k;
      wrap.appendChild(composer(key, hint, function (text) {
        return api(path, { cardId: r.cardId, at: r.at, text: text }).then(function (res) { if (res && res.ok) resultOpen[k] = ''; return res; });
      }, kind === 'reopen' ? 'Reopen card' : kind === 'reply' ? 'Send' : 'Make card', kind === 'reopen'));
    }
    return wrap;
  }
  function renderResults() {
    var items = data.results || [];
    if (!items.length) { put('r:none', function () { return el('p', 'muted', 'Nothing here yet. Answers to your questions and passed final checks land here.'); }); return; }
    items.forEach(function (r) {
      put('r:' + JSON.stringify([r, fmtWhen(r.at), resultOpen[resultRowKey(r)] || '', errors['res:' + (resultOpen[resultRowKey(r)] || '') + ':' + resultRowKey(r)] || '']), function () {
        var c = el('div', 'card');
        c.appendChild(titleLink('name', r.cardId, r.title));
        var meta = el('div', 'muted', (r.label === 'check' ? 'Check passed' : 'Answer') + (r.seen ? '' : ' - new') + (fmtWhen(r.at) ? ' - ' + fmtWhen(r.at) : ''));
        c.appendChild(meta);
        c.appendChild(questionNode(r.text));
        c.appendChild(resultActions(r));
        return c;
      });
    });
  }
  function markResultsSeen() {
    if (!data || !(data.results || []).some(function (r) { return !r.seen; })) return;
    api('/api/results/seen', {}).catch(function () { /* the badge clears on the next open */ });
  }
  function renderFeedback() {
    var items = data.feedback || [];
    if (!items.length) { put('fb:none', function () { return el('p', 'muted', 'No unhandled game feedback.'); }); return; }
    items.forEach(function (r) {
      put('fb:' + JSON.stringify([r, picks[r.id] || '', errors['fb:' + r.id] || '']), function () { return feedbackCard(r); });
    });
  }
  function feedbackCard(r) {
    var c = el('div', 'card');
    c.appendChild(el('div', 'name', r.title || r.id));
    c.appendChild(el('div', 'muted', [r.game, r.version, r.time].filter(Boolean).join(' - ')));
    if (r.text) c.appendChild(el('div', 'task-title', r.text));
    if (r.screenshotPath) {
      var img = el('img', 'fbshot');
      img.src = '/api/file?p=' + encodeURIComponent(r.screenshotPath) + '&t=' + encodeURIComponent(token);
      img.loading = 'lazy';
      c.appendChild(img);
    }
    var sel = el('select', 'fbpick');
    var boss = el('option', '', 'Boss decides');
    boss.value = 'boss';
    sel.appendChild(boss);
    data.agents.filter(function (a) { return !a.isGod; }).concat(data.dormant || []).forEach(function (a) {
      var o = el('option', '', nameFor(a.id));
      o.value = a.id;
      sel.appendChild(o);
    });
    sel.value = picks[r.id] || 'boss';
    sel.onchange = function () { picks[r.id] = sel.value; };
    c.appendChild(sel);
    var note = el('textarea', 'fbnote');
    note.placeholder = 'Your thoughts / what to do about this';
    note.value = notes[r.id] !== undefined ? notes[r.id] : (r.note || '');
    note.oninput = function () { notes[r.id] = note.value; };
    note.onchange = function () { api('/api/feedback/note', { reportId: r.id, note: note.value }); };
    c.appendChild(note);
    var row = el('div', 'task-meta');
    var send = el('button', 'send', 'Send to agent');
    send.onclick = function () {
      send.disabled = true;
      api('/api/feedback/send', { reportId: r.id, agentId: sel.value, note: note.value }).then(function (res) {
        if (res && res.ok) { errors['fb:' + r.id] = ''; refresh(); }
        else { errors['fb:' + r.id] = (res && res.error) || 'Not sent'; render(); }
      }).catch(function () { errors['fb:' + r.id] = 'Not sent'; render(); });
    };
    var dis = el('button', 'send fbdismiss', 'Dismiss');
    dis.onclick = function () {
      dis.disabled = true;
      api('/api/feedback/dismiss', { reportId: r.id }).then(function () { refresh(); }).catch(function () { render(); });
    };
    row.appendChild(send);
    row.appendChild(dis);
    c.appendChild(row);
    if (errors['fb:' + r.id]) c.appendChild(el('div', 'err', errors['fb:' + r.id]));
    return c;
  }
  ${PHONE_ASK_PARTS}
  function askCard(q) {
    var c = el('div', 'card');
    var head = el('div', 'askhead');
    head.style.display = 'flex'; head.style.alignItems = 'baseline'; head.style.flexWrap = 'wrap'; head.style.gap = '6px';
    head.appendChild(titleLink('name', q.id, q.title));
    if (q.difficulty) head.appendChild(el('span', 'muted', q.difficulty));
    c.appendChild(head);
    if (q.prio) {
      var badge = el('button', 'prio-badge');
      var why = el('span', 'muted prio-why');
      badge.onclick = function () { prioOpen[q.id] = !prioOpen[q.id]; render(); };
      c.prio = { badge: badge, why: why };
      var line = el('div', 'prio-line');
      line.appendChild(badge);
      line.appendChild(why);
      c.appendChild(line);
    }
    if (q.assignee) c.appendChild(el('div', 'muted', q.assignee));
    (q.relations || []).forEach(function (line) { c.appendChild(el('div', 'muted', line)); });
    var asked = fmtWhen(q.askedAt);
    if (asked) c.appendChild(el('div', 'muted', 'Asked ' + asked));
    c.appendChild(questionNode(q.q));
    if (q.code) c.appendChild(codeNode(q));
    var row = el('div', 'btnrow');
    var shelve = el('button', 'pchip', 'Backlog');
    shelve.onclick = function () {
      shelve.disabled = true;
      api('/api/backlog', { taskId: q.id }).then(function (r) {
        if (r && r.ok) { errors['bl:' + q.id] = ''; refresh(); }
        else { errors['bl:' + q.id] = (r && r.error) || 'Could not move this card to the Backlog. Try again.'; render(); }
      }).catch(function () { errors['bl:' + q.id] = 'Could not move this card to the Backlog. Try again.'; render(); });
    };
    var dismissKey = q.id + ':' + q.q;
    var dismiss = el('button', 'pchip', '\u2715 Dismiss');
    dismiss.setAttribute('aria-label', 'Dismiss this question without answering');
    dismiss.disabled = !!dismissBusy[dismissKey];
    dismiss.onclick = function () {
      if (dismissBusy[dismissKey]) return;
      dismissBusy[dismissKey] = true;
      dismiss.disabled = true;
      api('/api/dismiss', { taskId: q.id, q: q.q }).then(function (r) {
        dismissBusy[dismissKey] = false;
        if (r && r.ok) { errors['bl:' + q.id] = ''; refresh(); }
        else { errors['bl:' + q.id] = (r && r.error) || 'Could not dismiss this question. Try again.'; render(); }
      }).catch(function () { dismissBusy[dismissKey] = false; errors['bl:' + q.id] = 'Could not dismiss this question. Try again.'; render(); });
    };
    row.appendChild(shelve);
    row.appendChild(dismiss);
    // Merge: the same answer as typing "good", sent through /api/answer like a typed reply.
    if (q.merge) {
      var mergeKey = 'mg:' + q.id + ':' + q.q;
      var merge = el('button', 'pchip', 'Merge');
      merge.setAttribute('aria-label', 'Merge this branch: answers good');
      merge.disabled = !!mergeBusy[mergeKey];
      merge.onclick = function () {
        if (mergeBusy[mergeKey]) return;
        mergeBusy[mergeKey] = true;
        merge.disabled = true;
        api('/api/answer', { taskId: q.id, q: q.q, text: 'good' }).then(function (r) {
          mergeBusy[mergeKey] = false;
          if (r && r.ok) { errors[mergeKey] = ''; refresh(); }
          else { errors[mergeKey] = (r && r.error) || 'Could not merge. Try again.'; render(); }
        }).catch(function () { mergeBusy[mergeKey] = false; errors[mergeKey] = 'Could not merge. Try again.'; render(); });
      };
      row.appendChild(merge);
    }
    c.appendChild(row);
    if (errors['bl:' + q.id]) c.appendChild(el('div', 'err', errors['bl:' + q.id]));
    if (q.merge && errors['mg:' + q.id + ':' + q.q]) c.appendChild(el('div', 'err', errors['mg:' + q.id + ':' + q.q]));
    if (q.secret) c.appendChild(secretField(q));
    else c.appendChild(composer('ans:' + q.id + ':' + q.q, "Your answer, or 'done' with the result", function (text) {
      return api('/api/answer', { taskId: q.id, q: q.q, text: text });
    }));
    return c;
  }
  function taskAssignees(list) {
    return list.slice().sort(function (a, b) {
      if (a.assignee === 'unassigned') return 1;
      if (b.assignee === 'unassigned') return -1;
      return b.count - a.count || nameFor(a.assignee).localeCompare(nameFor(b.assignee));
    });
  }

  var PRIORITY_LABEL = { next: 'Next', high: 'High', medium: 'Medium', low: 'Low' };
  // The view the server filters the board with (the desktop Tasks panel's view). The Pool is 'unassigned' here.
  function tasksViewParam() {
    return JSON.stringify({
      project: taskProject || null,
      assignee: taskAssignee || null,
      priority: taskPriority || null,
      waiting: taskWaiting || null,
      query: taskQuery,
      sort: taskSort === 'newest' || taskSort === 'oldest' ? taskSort : 'default'
    });
  }

  // The view the current data was served for. While the chosen view differs (a filter or sort change whose reply has not
  // arrived, or failed), the list and count are not shown: they would be the old view's.
  var servedView = null;
  var refreshSeq = 0;
  function viewChanged() { render(); refresh(); }

  var TASK_STATUSES = ['doing', 'review', 'merging', 'blocked', 'todo', 'done'];
  function renderTasks() {
    if (!data.board) return;
    var tasksPending = servedView !== null && servedView !== tasksViewParam();

    var opts = data.taskOptions;
    var assignees = taskAssignees(opts.assignees);
    var boardTotal = data.boardTotal;

    // The server has already applied the project, assignee, priority and search filters and the Newest / Oldest sort.
    var statusCounts = {};
    TASK_STATUSES.forEach(function (s) { statusCounts[s] = 0; });
    data.board.forEach(function (t) {
      var s = t.status || 'todo';
      if (statusCounts[s] !== undefined) statusCounts[s]++;
    });

    var filtered = data.board.filter(function (t) {
      if (taskStatus && (t.status || 'todo') !== taskStatus) return false;
      return true;
    });

    function taskStartIso(t) {
      return t.startedAt || t.createdAt || '';
    }
    function taskFinishIso(t) {
      return t.doneAt || ((t.status || 'todo') === 'done' ? (t.updatedAt || '') : '');
    }
    function isoMs(iso) {
      var ms = Date.parse(iso || '');
      return isNaN(ms) ? null : ms;
    }

    var sorted = [];
    if (taskSort === 'status') {
      TASK_STATUSES.forEach(function (s) {
        var list = filtered.filter(function (t) { return (t.status || 'todo') === s; });
        if (s === 'done') list = list.slice().reverse();
        for (var i = 0; i < list.length; i++) sorted.push(list[i]);
      });
    } else if (taskSort === 'newest' || taskSort === 'oldest') {
      sorted = filtered;
    } else {
      var keyFn = taskSort === 'started' ? taskStartIso : taskFinishIso;
      var dir = taskSortDir === 'asc' ? 1 : -1;
      sorted = filtered.slice().sort(function (a, b) {
        var am = isoMs(keyFn(a));
        var bm = isoMs(keyFn(b));
        if (am === null && bm === null) return 0;
        if (am === null) return 1;
        if (bm === null) return -1;
        return (am - bm) * dir;
      });
    }

    var total = sorted.length;
    var totalPages = Math.ceil(total / PAGE_SIZE) || 1;
    if (taskPage > totalPages) taskPage = totalPages;
    if (taskPage < 1) taskPage = 1;
    var startIdx = (taskPage - 1) * PAGE_SIZE;
    var endIdx = Math.min(startIdx + PAGE_SIZE, total);
    var pageTasks = sorted.slice(startIdx, endIdx);
    var filterOn = !!(taskProject || taskAssignee || taskPriority || taskWaiting || taskQuery || taskStatus);

    var mergeLanes = data.mergeProgress || [];
    var mergeOnlyOn = data.mergeOnly === true;
    var drained = mergeLanes.every(function (l) { return !l.running && !l.queue.length; });
    putProjectFocus();
    putProjectSwitches();
    put('t:mergeonly:' + mergeOnlyOn + drained, function () {
      var box = el('div', 'mobox');
      var mrow = el('div', 'mochips');
      mrow.appendChild(el('span', 'mochip' + (mergeOnlyOn ? ' on' : ''), 'merge-only ' + (mergeOnlyOn ? 'on' : 'off')));
      var mbtn = el('button', 'mochip', mergeOnlyOn ? 'Turn off' : 'Turn on');
      mbtn.setAttribute('aria-label', mergeOnlyOn ? 'Turn merge-only off' : 'Turn merge-only on');
      mbtn.onclick = function () { setMergeOnly(!mergeOnlyOn); };
      mrow.appendChild(mbtn);
      box.appendChild(mrow);
      if (mergeOnlyOn && drained) box.appendChild(el('div', 'muted', 'queue drained, new work paused'));
      return box;
    });
    put('t:merge:' + JSON.stringify(mergeLanes), function () {
      var box = el('div', 'pmerge-lines');
      mergeLanes.forEach(function (l) {
        var filled = l.fraction === null ? 0 : Math.round(l.fraction * MERGE_BAR_CELLS);
        var bar = l.running && l.fraction === null ? new Array(MERGE_BAR_CELLS + 1).join('~') : new Array(filled + 1).join('#') + new Array(MERGE_BAR_CELLS - filled + 1).join('-');
        var parts = [l.lane.toUpperCase() + ' [' + bar + ']'];
        if (l.running) {
          parts.push(l.cards + (l.cards === 1 ? ' card' : ' cards'));
          var runDone = l.runElapsedMin === null || l.runElapsedMin === undefined ? l.elapsedMin : l.runElapsedMin;
          if (l.run) parts.push('run ' + l.run + ' of up to ' + l.runsMax);
          parts.push(l.expectedMin === null ? runDone + ' min' : runDone + ' of ~' + l.expectedMin + ' min');
          if (l.run) parts.push(l.elapsedMin + ' min in all');
        } else {
          parts.push('idle');
        }
        if (l.queue.length) {
          var starving = l.queue.some(function (c) { return c.nearStarved; });
          parts.push(l.queue.length + ' queued' + (starving ? ' !' : ''));
        }
        box.appendChild(el('div', 'pmerge' + (l.overrun ? ' over' : ''), parts.join(' · ')));
      });
      return box;
    });
    put('t:filters:' + JSON.stringify([taskProject, taskStatus, taskAssignee, taskPriority, taskWaiting, taskQuery, taskSort, taskSortDir, total, boardTotal, data.board.length, statusCounts, opts]), function () {
      var wrap = el('div', 'tfilter-bar');

      var statusWrap = el('div', 'pchips');
      var allChip = el('button', 'pchip' + (!taskStatus ? ' on' : ''), 'All ' + data.board.length);
      allChip.onclick = function () { setTaskStatus(''); render(); };
      statusWrap.appendChild(allChip);
      TASK_STATUSES.forEach(function (s) {
        var count = statusCounts[s] || 0;
        var chip = el('button', 'pchip' + (taskStatus === s ? ' on' : ''), s + ' ' + count);
        chip.onclick = function () {
          setTaskStatus(taskStatus === s ? '' : s);
          render();
        };
        statusWrap.appendChild(chip);
      });
      wrap.appendChild(statusWrap);

      var waitWrap = el('div', 'pchips wchips');
      waitWrap.appendChild(el('span', 'tsort-label', 'Waiting on:'));
      ['lime', 'card', 'worker', 'progress'].forEach(function (w) {
        var chip = el('button', 'wchip' + (taskWaiting === w ? ' on' : ''), WAITING_LABEL[w] + ' ' + ((opts.waiting && opts.waiting[w]) || 0));
        chip.dataset.waiting = w;
        chip.onclick = function () { setTaskWaiting(taskWaiting === w ? '' : w); viewChanged(); };
        waitWrap.appendChild(chip);
      });
      wrap.appendChild(waitWrap);
      var ac = opts.awaitingClose;
      wrap.appendChild(el('p', 'muted', 'Awaiting close ' + ((ac && ac.awaiting) || 0) + (ac && ac.stale ? ' (' + ac.stale + ' stale)' : '')));

      var row = el('div', 'tfilter-row');

      var pSel = el('select', 'tselect');
      pSel.setAttribute('aria-label', 'Filter by project');
      var pOptAll = el('option', null, 'All Projects (' + boardTotal + ')');
      pOptAll.value = '';
      pOptAll.setAttribute('value', '');
      pSel.appendChild(pOptAll);
      opts.projects.forEach(function (p) {
        var opt = el('option', null, p.project + ' (' + p.count + ')');
        opt.value = p.project;
        opt.setAttribute('value', p.project);
        pSel.appendChild(opt);
      });
      pSel.value = taskProject;
      pSel.onchange = function () { setTaskProject(pSel.value); viewChanged(); };
      row.appendChild(pSel);

      var aSel = el('select', 'tselect');
      aSel.setAttribute('aria-label', 'Filter by assignee');
      var aOptAll = el('option', null, 'All Assignees (' + boardTotal + ')');
      aOptAll.value = '';
      aOptAll.setAttribute('value', '');
      aSel.appendChild(aOptAll);
      assignees.forEach(function (a) {
        var label = a.assignee === 'unassigned' ? 'Unassigned' : nameFor(a.assignee);
        var opt = el('option', null, label + ' (' + a.count + ')');
        opt.value = a.assignee;
        opt.setAttribute('value', a.assignee);
        aSel.appendChild(opt);
      });
      aSel.value = taskAssignee;
      aSel.onchange = function () { setTaskAssignee(aSel.value); viewChanged(); };
      row.appendChild(aSel);

      var prSel = el('select', 'tselect');
      prSel.setAttribute('aria-label', 'Filter by priority');
      var prOptAll = el('option', null, 'All Priorities (' + boardTotal + ')');
      prOptAll.value = '';
      prOptAll.setAttribute('value', '');
      prSel.appendChild(prOptAll);
      ['next', 'high', 'medium', 'low'].forEach(function (lv) {
        var opt = el('option', null, PRIORITY_LABEL[lv] + ' (' + opts.priorities[lv] + ')');
        opt.value = lv;
        opt.setAttribute('value', lv);
        prSel.appendChild(opt);
      });
      prSel.value = taskPriority;
      prSel.onchange = function () { setTaskPriority(prSel.value); viewChanged(); };

      wrap.appendChild(row);

      var prRow = el('div', 'tfilter-row');
      prRow.appendChild(prSel);
      wrap.appendChild(prRow);
      return wrap;
    });

    // The search box is its own node, keyed on the saved query alone: a poll that only changes counts must not rebuild it
    // (a rebuild drops the text being typed and the focus).
    put('t:search:' + JSON.stringify([taskQuery]), function () {
      var searchRow = el('div', 'tfilter-row');
      var search = el('input', 'tsearch');
      search.type = 'search';
      search.placeholder = 'Search id or title';
      search.setAttribute('aria-label', 'Search tasks');
      search.value = taskQuery;
      search.onchange = function () { setTaskQuery(search.value.trim()); viewChanged(); };
      searchRow.appendChild(search);
      return searchRow;
    });

    put('t:sortbar:' + JSON.stringify([taskStatus, taskProject, taskAssignee, taskPriority, taskWaiting, taskQuery, taskSort, taskSortDir, total, boardTotal, tasksPending, taskStatus === 'review' ? data.reviewWaitCounts : null]), function () {
      var wrap = el('div', 'tfilter-bar');
      var sortRow = el('div', 'tsort-row');
      sortRow.appendChild(el('span', 'tsort-label', 'Sort:'));
      [
        { id: 'status', label: 'Status' },
        { id: 'started', label: 'Start date' },
        { id: 'finished', label: 'Finished date' },
        { id: 'newest', label: 'Newest' },
        { id: 'oldest', label: 'Oldest' }
      ].forEach(function (opt) {
        var sb = el('button', 'tsort-btn' + (taskSort === opt.id ? ' on' : ''), opt.label);
        sb.dataset.sort = opt.id;
        sb.onclick = function () { setTaskSort(opt.id); viewChanged(); };
        sortRow.appendChild(sb);
      });
      if (taskSort === 'started' || taskSort === 'finished') {
        var dirBtn = el('button', 'tsort-dir', taskSortDir === 'asc' ? '\u2191 Oldest' : '\u2193 Newest');
        dirBtn.setAttribute('aria-label', 'Toggle sort direction');
        dirBtn.onclick = function () { setTaskSortDir(taskSortDir === 'desc' ? 'asc' : 'desc'); render(); };
        sortRow.appendChild(dirBtn);
      }
      wrap.appendChild(sortRow);

      if (taskStatus === 'review' && data.reviewWaitCounts) {
        var rwc = data.reviewWaitCounts;
        var rwParts = [];
        [['merge-suite', 'suite'], ['merge-review', 'review'], ['reviewer', 'reviewer'], ['boss-review', 'Boss'], ['merge-approval', 'approval'], ['stranded', 'stranded']].forEach(function (k) {
          if (rwc[k[0]]) rwParts.push(rwc[k[0]] + ' ' + k[1]);
        });
        if (rwParts.length) wrap.appendChild(el('div', 'tcount', 'Review waiting on: ' + rwParts.join(' · ')));
      }
      if (filterOn) {
        wrap.appendChild(el('div', 'tcount', tasksPending ? 'Updating...' : total + ' of ' + boardTotal + ' tasks'));
        var actBar = el('div', 'tactive-bar');
        var parts = [];
        if (taskStatus) parts.push('status: ' + taskStatus);
        if (taskProject) parts.push('project: ' + taskProject);
        if (taskAssignee) parts.push('assignee: ' + (taskAssignee === 'unassigned' ? 'unassigned' : nameFor(taskAssignee)));
        if (taskPriority) parts.push('priority: ' + PRIORITY_LABEL[taskPriority]);
        if (taskWaiting) parts.push('waiting on: ' + WAITING_LABEL[taskWaiting]);
        if (taskQuery) parts.push('search: ' + taskQuery);
        actBar.appendChild(el('span', 'muted', 'Filters: ' + parts.join(', ')));
        var clr = el('button', 'tclear-btn', 'Clear all');
        clr.onclick = function () { clearTaskFilters(); viewChanged(); };
        actBar.appendChild(clr);
        wrap.appendChild(actBar);
      }

      return wrap;
    });

    if (tasksPending) {
      put('t:pending', function () {
        var p = el('p', 'muted', 'Updating...');
        p.style.textAlign = 'center';
        p.style.padding = '24px 0';
        return p;
      });
      return;
    }

    function makePagingBar(isTop) {
      var bar = el('div', 'tpaging');
      bar.appendChild(el('span', 'tpage-info', 'Showing ' + (startIdx + 1) + '–' + endIdx + ' of ' + total));
      var btns = el('div', 'tpage-btns');
      var prev = el('button', 'tpage-btn', 'Prev');
      if (taskPage <= 1) prev.disabled = true;
      prev.onclick = function () {
        if (taskPage > 1) { setTaskPage(taskPage - 1); render(); window.scrollTo(0, 0); }
      };
      btns.appendChild(prev);
      btns.appendChild(el('span', 'tpage-num', 'Page ' + taskPage + ' of ' + totalPages));
      var next = el('button', 'tpage-btn', 'Next');
      if (taskPage >= totalPages) next.disabled = true;
      next.onclick = function () {
        if (taskPage < totalPages) { setTaskPage(taskPage + 1); render(); window.scrollTo(0, 0); }
      };
      btns.appendChild(next);
      bar.appendChild(btns);
      return bar;
    }

    if (total > 0) {
      put('t:page:top:' + JSON.stringify([taskPage, totalPages, total, startIdx, endIdx]), function () {
        return makePagingBar(true);
      });
    }

    if (total === 0) {
      put('t:empty:' + JSON.stringify([taskProject, taskStatus, taskAssignee]), function () {
        var msg = !boardTotal ? 'No tasks on the board.' : 'No tasks match the selected filters.';
        var p = el('p', 'muted', msg);
        p.style.textAlign = 'center';
        p.style.padding = '24px 0';
        return p;
      });
    } else {
      put('t:list:' + JSON.stringify([taskPage, taskSort, taskSortDir, pageTasks.map(function (t) { return [t.id, t.title, t.status, t.assignee, t.project, t.createdAt || '', t.startedAt || '', t.doneAt || '', t.updatedAt || '', t.waitingOn || '', (t.origin && t.origin.kind) || '', t.wait ? t.wait.line : '']; })]), function () {
        var c = el('div', 'card');
        pageTasks.forEach(function (t) {
          var d = el('div', 'task');
          d.appendChild(titleLink('task-title', t.id, t.title));
          var meta = el('div', 'task-meta');
          meta.appendChild(el('span', 'status ' + (t.status || 'todo'), t.status || 'todo'));
          var p = t.project;
          if (p) {
            meta.appendChild(el('span', 'task-proj', p));
          }
          if (t.assignee) {
            meta.appendChild(el('span', 'muted', '@' + nameFor(t.assignee)));
          }
          if (t.waitingOn) meta.appendChild(el('span', 'task-wait ' + t.waitingOn, WAITING_LABEL[t.waitingOn]));
          if (t.origin && t.origin.kind === DAILY_REVIEW_KIND) meta.appendChild(el('span', 'task-origin', DAILY_REVIEW_LABEL));
          if (taskSort === 'started') {
            var sTxt = fmtShortDate(taskStartIso(t));
            if (sTxt) meta.appendChild(el('span', 'muted', 'Started ' + sTxt));
          } else if (taskSort === 'finished') {
            var fTxt = fmtShortDate(taskFinishIso(t));
            if (fTxt) meta.appendChild(el('span', 'muted', 'Finished ' + fTxt));
          }
          d.appendChild(meta);
          if (t.wait) {
            var wl = el('div', 'task-meta', t.wait.line);
            if (t.wait.kind === 'stranded') { wl.style.color = '#c0392b'; wl.style.fontWeight = '600'; }
            d.appendChild(wl);
          }
          c.appendChild(d);
        });
        return c;
      });
    }

    if (totalPages > 1) {
      put('t:page:bot:' + JSON.stringify([taskPage, totalPages, total, startIdx, endIdx]), function () {
        return makePagingBar(false);
      });
    }
  }

  var NEW_PROJECT_KEY = 'md-phone-newBacklogProject';
  // The add row: title and details live in drafts so a half-typed item blocks a reload.
  function addRow() {
    var box = el('div', 'card');
    var projects = data.projects || [];
    var title = el('input');
    title.type = 'text';
    title.placeholder = 'New backlog item';
    title.dataset.key = 'bladd:title';
    title.value = drafts['bladd:title'] || '';
    title.oninput = function () { drafts['bladd:title'] = title.value; };
    var details = el('textarea');
    details.placeholder = 'Details (optional)';
    details.dataset.key = 'bladd:details';
    details.value = drafts['bladd:details'] || '';
    details.oninput = function () { drafts['bladd:details'] = details.value; };
    var pick = el('select');
    var last = ''; try { last = localStorage.getItem(NEW_PROJECT_KEY) || ''; } catch (e) {}
    var want = backlogProject || last;
    projects.forEach(function (p) { var o = el('option', null, p); o.value = p; if (p === want) o.selected = true; pick.appendChild(o); });
    var add = el('button', 'send', 'Add to Backlog');
    add.onclick = function () {
      var t = title.value.trim();
      if (!t) { errors['bladd'] = 'Write a title first.'; render(); return; }
      add.disabled = true;
      api('/api/backlog-add', { title: t, details: details.value, project: pick.value }).then(function (r) {
        if (r && r.ok) {
          try { localStorage.setItem(NEW_PROJECT_KEY, pick.value); } catch (e) {}
          drafts['bladd:title'] = ''; drafts['bladd:details'] = ''; errors['bladd'] = '';
          title.value = ''; details.value = ''; add.disabled = false; refresh();
        } else { errors['bladd'] = (r && r.error) || 'Could not add this item. Try again.'; render(); }
      }).catch(function () { errors['bladd'] = 'Could not add this item. Try again.'; render(); });
    };
    box.appendChild(title);
    box.appendChild(details);
    box.appendChild(pick);
    box.appendChild(add);
    if (errors['bladd']) box.appendChild(el('div', 'err', errors['bladd']));
    return box;
  }
  function renderBacklog() {
    var backlog = data.backlog || [];
    if ((data.projects || []).length) {
      put('b:add:' + JSON.stringify([data.projects, backlogProject, errors['bladd'] || '']), addRow);
    }
    if (!backlog.length) {
      put('b:empty', function () {
        var p = el('p', 'muted', 'Nothing in the backlog.');
        p.style.textAlign = 'center';
        p.style.padding = '24px 0';
        return p;
      });
      return;
    }
    var projects = projectCounts(backlog);
    if (projects.length > 1 || backlogProject) put('b:chips:' + JSON.stringify([projects, backlogProject, backlog.length]), function () {
      var bar = el('div', 'pchips');
      bar.appendChild(chip('All', backlog.length, !backlogProject, '', setBacklogProject));
      projects.forEach(function (p) { bar.appendChild(chip(p.project, p.count, backlogProject === p.project, p.project, setBacklogProject)); });
      if (backlogProject && !projects.some(function (p) { return p.project === backlogProject; })) bar.appendChild(chip(backlogProject, 0, true, backlogProject, setBacklogProject));
      return bar;
    });
    var shownBacklog = backlogProject ? backlog.filter(function (t) { return t.project === backlogProject; }) : backlog;
    if (!shownBacklog.length) put('b:none:' + backlogProject, function () {
      var p = el('p', 'muted', 'Nothing from ' + backlogProject + ' in the backlog.');
      p.style.textAlign = 'center';
      p.style.padding = '24px 0';
      return p;
    });
    shownBacklog.forEach(function (t) {
      var key = 'b:card:' + JSON.stringify([t.id, t.title, t.project, t.assignee, t.description, t.q, t.backloggedAt, t.stuck, t.stuckCount, backlogErrors[t.id], backlogBusy[t.id]]);
      put(key, function () {
        var c = el('div', 'card');
        c.appendChild(titleLink('name', t.id, t.title || t.id));
        var meta = el('div', 'task-meta');
        if (t.project) meta.appendChild(el('span', 'task-proj', t.project));
        if (t.assignee) meta.appendChild(el('span', 'muted', '@' + nameFor(t.assignee)));
        c.appendChild(meta);
        if (t.description) {
          c.appendChild(el('h2', null, 'Description'));
          c.appendChild(questionNode(t.description));
        }
        if (t.q) {
          c.appendChild(el('h2', null, 'Open question'));
          c.appendChild(questionNode(t.q));
        }
        var shelvedAt = Date.parse(t.backloggedAt);
        if (!isNaN(shelvedAt)) c.appendChild(el('div', 'muted', 'Shelved ' + new Date(shelvedAt).toLocaleDateString()));
        var bringBack = el('button', 'send', 'Bring back');
        bringBack.disabled = !!backlogBusy[t.id];
        bringBack.onclick = function () {
          if (backlogBusy[t.id]) return;
          backlogBusy[t.id] = true;
          backlogErrors[t.id] = '';
          render();
          api('/api/unbacklog', { taskId: t.id }).then(function (r) {
            backlogBusy[t.id] = false;
            if (!r || !r.ok) {
              backlogErrors[t.id] = (r && r.error) || 'Could not bring this card back. Try again.';
              render();
            } else {
              backlogErrors[t.id] = '';
              refresh();
            }
          }).catch(function () {
            backlogBusy[t.id] = false;
            backlogErrors[t.id] = 'Could not bring this card back. Try again.';
            render();
          });
        };
        c.appendChild(bringBack);
        if (backlogErrors[t.id]) c.appendChild(el('div', 'err', backlogErrors[t.id]));
        if (t.stuckCount) {
          c.appendChild(el('h2', null, t.stuckCount + (t.stuckCount === 1 ? ' card stuck behind this' : ' cards stuck behind this')));
          t.stuck.forEach(function (d) {
            c.appendChild(el('div', 'muted', '\u2514 ' + d.title + (d.assignee ? ' (' + nameFor(d.assignee) + ')' : '')));
          });
          if (t.stuckCount > t.stuck.length) c.appendChild(el('div', 'muted', '+' + (t.stuckCount - t.stuck.length) + ' more'));
        }
        return c;
      });
    });
  }

  function render() {
    // Replies scroll independently of the page; card replacements must restore both.
    var replyScroll = Object.create(null);
    document.querySelectorAll('.reply').forEach(function (reply) {
      replyScroll[reply.dataset.agentId] = {
        top: reply.scrollTop,
        bottom: reply.scrollHeight - reply.clientHeight - reply.scrollTop <= 1
      };
    });
    var tailScroll = Object.create(null);
    document.querySelectorAll('.tail').forEach(function (t) {
      tailScroll[t.dataset.agentId] = { top: t.scrollTop, bottom: t.scrollHeight - t.clientHeight - t.scrollTop <= 24 };
    });
    var scrollY = window.scrollY;
    var active = document.activeElement, sel = active && active.tagName === 'TEXTAREA'
      ? { key: active.dataset.key, s: active.selectionStart, e: active.selectionEnd } : null;
    next = {}; out = [];
    document.querySelectorAll('nav button').forEach(function (b) { b.className = b.dataset.tab === tab ? 'on' : ''; });
    var badge = document.getElementById('askBadge');
    badge.textContent = '';
    var fbBadge = document.getElementById('feedbackBadge');
    if (fbBadge) fbBadge.textContent = '';
    var resBadge = document.getElementById('resultsBadge');
    if (resBadge) resBadge.textContent = '';
    if (!token) put('gate', function () { return el('div', 'gate', 'Open this page from the link the app gives you (it carries the key).'); });
    else if (!data) put('loading', function () { return el('p', 'muted', 'Loading...'); });
    else {
      if (data.asks.length) badge.appendChild(el('span', 'badge', String(data.asks.length)));
      if (fbBadge && data.feedback && data.feedback.length) fbBadge.appendChild(el('span', 'badge', String(data.feedback.length)));
      var unseen = (data.results || []).filter(function (r) { return !r.seen; }).length;
      if (resBadge && unseen && tab !== 'results') resBadge.appendChild(el('span', 'badge', String(unseen)));
      if (detailId) renderDetail();
      else if (tab === 'floor') renderFloor(); else if (tab === 'ask') renderAsk(); else if (tab === 'results') renderResults(); else if (tab === 'feedback') renderFeedback(); else if (tab === 'backlog') renderBacklog(); else renderTasks();
    }
    nodes = next;
    // Only nodes out of place move; a node that stays is never detached.
    out.forEach(function (n, i) { if (main.children[i] !== n) main.insertBefore(n, main.children[i] || null); });
    while (main.children.length > out.length) main.removeChild(main.lastElementChild);
    document.querySelectorAll('.reply').forEach(function (reply) {
      var saved = replyScroll[reply.dataset.agentId];
      if (saved) reply.scrollTop = saved.bottom ? reply.scrollHeight - reply.clientHeight : saved.top;
    });
    document.querySelectorAll('.tail').forEach(function (t) {
      var saved = tailScroll[t.dataset.agentId];
      t.scrollTop = !saved || saved.bottom ? t.scrollHeight - t.clientHeight : saved.top;
    });
    window.scrollTo(0, scrollY);
    if (sel) {
      var again = Array.prototype.find.call(document.querySelectorAll('textarea'), function (t) { return t.dataset.key === sel.key; });
      if (again) { again.focus({ preventScroll: true }); try { again.setSelectionRange(sel.s, sel.e); } catch (e) {} }
    }
  }
  // A page loaded before a Camp restart renders new features with old code: reload once
  // per server build. The attempt is recorded first, so a page that still differs after
  // the reload (a cached copy) says so instead of looping.
  // A reload drops in-memory drafts, so it waits until no answer is half typed. An unsent reply with no box is saved, and must not hold the reload forever.
  function draftInProgress() {
    var idle = {};
    unsentReplies().forEach(function (u) { idle[u.key] = true; });
    if (Object.keys(drafts).some(function (k) { return drafts[k] && !idle[k]; })) return true;
    var a = document.activeElement;
    if (a && (a.tagName === 'TEXTAREA' || a === focusSel)) return true;
    return Array.prototype.some.call(document.querySelectorAll('textarea'), function (t) { return t.value; });
  }
  function reloadForNewBuild(d) {
    if (!d || !d.build || BUILD.indexOf('__') === 0 || d.build === BUILD) return false;
    if (draftInProgress()) return false;
    var tried = '';
    try { tried = sessionStorage.getItem(RELOAD_KEY) || ''; } catch (e) {}
    if (tried === d.build) { document.getElementById('stamp').textContent = 'Camp updated: reload this page'; return false; }
    try { sessionStorage.setItem(RELOAD_KEY, d.build); } catch (e) { return false; }
    location.reload();
    return true;
  }
  function refresh() {
    if (!token) { render(); return; }
    var seq = ++refreshSeq;
    var sentView = tasksViewParam();
    api('/api/state?tv=' + encodeURIComponent(sentView)).then(function (d) {
      if (seq !== refreshSeq) return;
      var viewMoved = servedView !== sentView;
      servedView = sentView;
      document.getElementById('stamp').textContent = 'updated ' + new Date().toLocaleTimeString();
      if (reloadForNewBuild(d)) return;
      Object.keys(tailOpen).forEach(function (id) { if (tailOpen[id]) loadTail(id); });
      // An unchanged poll leaves the page alone: no flicker, nothing to restore.
      var json = JSON.stringify(d);
      if (json === lastJson && data && !viewMoved) return;
      lastJson = json;
      data = d;
      render();
      tickAges();
      if (detailId) loadDetail();
    }).catch(function (e) {
      document.getElementById('stamp').textContent = e.message === 'auth' ? 'key rejected' : e.message === 'stale' ? 'stale page: reload' : 'offline';
      if (e.message === 'auth') { token = ''; render(); }
    });
  }
  document.getElementById('nav').onclick = function (ev) {
    var b = ev.target.closest('button');
    if (b) { tab = b.dataset.tab; detailId = ''; detail = null; detailError = ''; if (tab === 'results') markResultsSeen(); render(); window.scrollTo(0, 0); }
  };
  refresh();
  setInterval(function () { if (!document.hidden) { refresh(); tickAges(); } }, 4000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });
})();
</script>
</body>
</html>
`;

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `page` with the app's name in its title and header (pages carry the default name). */
export function brandPhonePage(page: string, title: string): string {
  if (title === DEFAULT_APP_TITLE) return page;
  const name = escapeHtml(title);
  return page
    .replace(`<title>${DEFAULT_APP_TITLE}</title>`, `<title>${name}</title>`)
    .replace(`<h1>${DEFAULT_APP_TITLE}</h1>`, `<h1>${name}</h1>`);
}
