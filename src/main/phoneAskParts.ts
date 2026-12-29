/** Page script for parts of a phone ask card: the closed "Show the code" and the priority breakdown. Runs inside PHONE_PAGE, which gives it el(). */
export const PHONE_ASK_PARTS = `// Which asks have their code open: the card is rebuilt as its "asked ... ago" line moves on.
  var codeOpen = {};
  function codeNode(q) {
    var k = q.id + ':' + q.q;
    var d = el('details');
    d.open = !!codeOpen[k];
    d.ontoggle = function () { codeOpen[k] = d.open; };
    var head = el('summary', 'askcodehead', 'Show the code');
    head.style.cssText = 'cursor: pointer; padding: 10px 0;';
    var pre = el('pre', 'askcode', q.code);
    pre.style.cssText = 'margin: 0; max-height: 60vh; overflow: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; border: 1px solid var(--line); padding: 8px;';
    d.appendChild(head);
    d.appendChild(pre);
    return d;
  }
  // A phone has no hover, so a tap on the score shows its breakdown. Kept by card id, so every row of the card opens and a redraw leaves it open.
  var prioOpen = {};
  function showPrio(node, q) {
    var p = node.prio;
    p.badge.textContent = String(q.prio.score);
    p.badge.setAttribute('aria-label', 'Priority score ' + q.prio.score + ': ' + q.prio.breakdown);
    p.why.textContent = q.prio.breakdown;
    p.why.hidden = !prioOpen[q.id];
  }`;
