#!/usr/bin/env python3
"""Code Mode vs classic comparison over Claude Code session transcripts.

Corrected copy of god's research/codemode-compare.py (card task-20261206100940-2072).
Tool-result errors leave out two kinds of result, which are not model tool errors:
  - virtual results: tool_use id starts with "repl_" or the record has isVirtual
    (REPL file(p).exists() polls and REPL-run Bash, synthetic model <synthetic>);
    they leave the denominator too.
  - burner timeouts: a Bash command matching BURNER_RE whose result is "Exit code 124"
    (deliberate CPU load: timeout N bash -c 'while :; do :; done').
Real Read misses ("File does not exist") still count as errors.

Usage: python3 codemode_compare.py [projects_root]
"""
import collections
import glob
import json
import os
import re
import statistics as st
import sys

ROOT = os.path.expanduser('~/.claude/projects')
SINCE = '2026-12-04'            # window start (ISO date prefix)
CUT = '2026-12-05T20:53:33'     # Code Mode switch
BOSS_DIR_NAME = 'HarnessAgents'  # boss session cwd: the hive checkout's directory name, whatever the machine's path
WORKER_CWD_MARK = '.hive-scratch'
VIRTUAL_ID_PREFIX = 'repl_'
BURNER_RE = re.compile(r'while\s*:\s*;\s*do\s*:\s*;\s*done')
TIMEOUT_RESULT_RE = re.compile(r'^\s*Exit code 124\s*$')
MISSING_FILE_TEXT = 'does not exist'
MODEL_FAMILIES = ('sonnet', 'haiku', 'opus')
USAGE_KEYS = ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens')
PCT = 100


def fam(model):
    m = (model or '').lower()
    for k in MODEL_FAMILIES:
        if k in m:
            return k
    return None


def is_burner(command):
    return bool(BURNER_RE.search(command or ''))


def result_text(block):
    c = block.get('content')
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return ''.join(x.get('text', '') for x in c if isinstance(x, dict))
    return ''


def parse_session(path):
    """Return a session dict, or None when it has no model turn in the window."""
    msgs = {}
    cwd = branch = first = None
    cmds = {}            # tool_use id -> (name, command)
    seen = set()
    err = res = virt = burner = read_miss = 0
    with open(path, errors='replace') as fh:
        lines = fh.readlines()
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        ts = d.get('timestamp')
        if ts and not first:
            first = ts
        if d.get('cwd') and not cwd:
            cwd = d['cwd']
        if d.get('gitBranch') and not branch:
            branch = d['gitBranch']
        t = d.get('type')
        if t == 'assistant':
            m = d['message']
            mid = m.get('id') or d['uuid']
            e = msgs.setdefault(mid, {'model': m.get('model'), 'ts': ts, 'usage': {}, 'tools': []})
            u = m.get('usage') or {}
            for k in USAGE_KEYS:
                e['usage'][k] = max(e['usage'].get(k, 0), u.get(k) or 0)
            c = m.get('content')
            if isinstance(c, list):
                for b in c:
                    if b.get('type') == 'tool_use':
                        inp = b.get('input') if isinstance(b.get('input'), dict) else {}
                        cmds[b.get('id')] = (b.get('name'), inp.get('command'))
                        if b.get('id') not in seen:
                            seen.add(b.get('id'))
                            e['tools'].append(b)
        elif t == 'user':
            c = d['message'].get('content')
            if not isinstance(c, list):
                continue
            for b in c:
                if b.get('type') != 'tool_result':
                    continue
                tid = b.get('tool_use_id') or ''
                if d.get('isVirtual') or tid.startswith(VIRTUAL_ID_PREFIX):
                    virt += 1
                    continue
                res += 1
                if not b.get('is_error'):
                    continue
                name, command = cmds.get(tid, (None, None))
                text = result_text(b)
                if name == 'Bash' and is_burner(command) and TIMEOUT_RESULT_RE.match(text):
                    burner += 1
                    continue
                err += 1
                if name == 'Read' and MISSING_FILE_TEXT in text:
                    read_miss += 1
    if not msgs or not first or (first < SINCE and max(e['ts'] for e in msgs.values()) < SINCE):
        return None
    turns = [e for e in msgs.values() if fam(e['model']) and e['ts'] and e['ts'] >= SINCE]
    if not turns:
        return None
    repl = [b for e in turns for b in e['tools'] if b['name'] == 'REPL']
    allt = [b for e in turns for b in e['tools']]
    firstrepl = min([e['ts'] for e in turns if any(b['name'] == 'REPL' for b in e['tools'])], default=None)
    sh = sum(len(re.findall(r'\$\x60|\$\(', (b.get('input') or {}).get('code', '')))
             for b in repl if isinstance(b.get('input'), dict))
    fm = collections.Counter(fam(e['model']) for e in turns).most_common(1)[0][0]
    if cwd and WORKER_CWD_MARK in cwd:
        kind = 'worker'
    elif cwd and os.path.basename(cwd.rstrip(os.sep)) == BOSS_DIR_NAME:
        kind = 'boss'
    else:
        kind = 'other'
    return dict(path=path, cwd=cwd, branch=branch, first=first, kind=kind,
                mode='code' if repl else 'classic', fam=fm, turns=turns,
                nrepl=len(repl), ntools=len(allt), sh=sh,
                err=err, res=res, virt=virt, burner=burner, read_miss=read_miss,
                firstrepl=firstrepl)


def tot(e):
    u = e['usage']
    return u['input_tokens'] + u['cache_creation_input_tokens'] + u['cache_read_input_tokens']


def summ(ss):
    T = [e for s in ss for e in s['turns']]
    if not T:
        return None
    o = [e['usage']['output_tokens'] for e in T]
    cr = [e['usage']['cache_read_input_tokens'] for e in T]
    ti = [tot(e) for e in T]
    nt = sum(s['ntools'] for s in ss)
    nr = sum(s['nrepl'] for s in ss)
    sh = sum(s['sh'] for s in ss)
    cards = collections.defaultdict(lambda: [0, 0])
    for s in ss:
        k = s['branch'] if s['branch'] and 'task-' in s['branch'] else s['path']
        cards[k][0] += len(s['turns'])
        cards[k][1] += sum(tot(e) + e['usage']['output_tokens'] for e in s['turns'])
    cv = list(cards.values())
    errs = sum(s['err'] for s in ss)
    res = sum(s['res'] for s in ss)
    misses = sum(s['read_miss'] for s in ss)
    return dict(
        sess=len(ss), cards=len(cards), turns=len(T),
        out_med=st.median(o), out_mean=round(st.mean(o)),
        cr_med=st.median(cr), cr_mean=round(st.mean(cr)),
        in_med=st.median(ti), in_mean=round(st.mean(ti)),
        tools_per_turn=round(nt / len(T), 2),
        sh_per_repl=round(sh / nr, 2) if nr else None,
        rt_per_sess=round(len(T) / len(ss), 1),
        rt_per_card_med=st.median([c[0] for c in cv]),
        tok_per_card_med=round(st.median([c[1] for c in cv])),
        tok_per_card_mean=round(st.mean([c[1] for c in cv])),
        results=res, errors=errs,
        err_pct=round(PCT * errs / max(1, res), 1),
        read_miss=misses,
        err_pct_no_read_miss=round(PCT * (errs - misses) / max(1, res), 1),
        virtual=sum(s['virt'] for s in ss), burner=sum(s['burner'] for s in ss))


def sessions(root):
    out = []
    for f in sorted(glob.glob(os.path.join(root, '*', '*.jsonl'))):
        s = parse_session(f)
        if s:
            out.append(s)
    return out


def main(root=ROOT):
    sess = sessions(root)
    for kind in ('worker', 'boss', 'other'):
        print('==', kind)
        for fm in MODEL_FAMILIES:
            for mode in ('classic', 'code'):
                r = summ([s for s in sess if s['kind'] == kind and s['fam'] == fm and s['mode'] == mode])
                if r:
                    print(fm, mode, r)
    print('code sessions starting before cutoff:',
          sum(1 for s in sess if s['mode'] == 'code' and s['first'] < CUT + 'Z'))


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else ROOT)
