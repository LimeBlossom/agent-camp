// The project on/off switches on the phone page: a fragment of the page script, interpolated into PHONE_PAGE.
// Uses the page-scope names from phonePage.ts (data, errors, put, el, api, lastJson, render, refresh).
export const PHONE_PROJECT_SWITCHES = `var switchesOpen = false;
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
  }`;
