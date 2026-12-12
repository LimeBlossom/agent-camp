"""Fixture test for codemode_compare: virtual REPL results and burner timeouts are not
tool errors; a real Read miss still is.  Run: python3 -m unittest discover -s tools/codemode-compare"""
import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import codemode_compare as cc  # noqa: E402

TS = '2026-12-06T10:00:00.000Z'
CWD = os.path.join(os.path.expanduser('~'), '.hive-scratch', 'charmander-mv1d931e', 'munder-difflin-Charmander')
BURN = "timeout 150 bash -c 'while :; do :; done'"


def asst(mid, model, blocks, virtual=False):
    rec = {'type': 'assistant', 'timestamp': TS, 'cwd': CWD, 'gitBranch': 'charmander/task-1',
           'message': {'id': mid, 'model': model,
                       'usage': {'input_tokens': 10, 'output_tokens': 5,
                                 'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 100},
                       'content': blocks}}
    if virtual:
        rec['isVirtual'] = True
    return rec


def result(tid, text, virtual=False):
    rec = {'type': 'user', 'timestamp': TS,
           'message': {'role': 'user', 'content': [
               {'type': 'tool_result', 'tool_use_id': tid, 'content': text, 'is_error': True}]}}
    if virtual:
        rec['isVirtual'] = True
    return rec


def tool(tid, name, **inp):
    return {'type': 'tool_use', 'id': tid, 'name': name, 'input': inp}


FIXTURE = [
    # real Haiku turn: a Read miss, a burner timeout, a non-burner timeout, a plain failure
    asst('m1', 'claude-haiku-5-5', [
        tool('toolu_read', 'Read', file_path='/x/result.json'),
        tool('toolu_burn', 'Bash', command=BURN),
        tool('toolu_t124', 'Bash', command='timeout 150 npm test'),
        tool('toolu_fail', 'Bash', command='false'),
    ]),
    result('toolu_read', 'File does not exist. Note: your current working directory is ' + CWD + '.'),
    result('toolu_burn', 'Exit code 124'),
    result('toolu_t124', 'Exit code 124'),
    result('toolu_fail', 'Exit code 1'),
    # virtual REPL turn: exists() poll read, a REPL-run burner, and a prefix-only virtual id
    asst('v1', '<synthetic>', [tool('repl_1', 'Read', file_path='/x/result.json')], virtual=True),
    result('repl_1', 'File does not exist', virtual=True),
    asst('v2', '<synthetic>', [tool('repl_2', 'Bash', command=BURN)], virtual=True),
    result('repl_2', 'Exit code 124', virtual=True),
    asst('v3', '<synthetic>', [tool('repl_3', 'Read', file_path='/x/other.json')]),
    result('repl_3', 'File does not exist'),
]


class CodeModeCompareTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix='cmc-test-')
        proj = os.path.join(self.root, 'proj')
        os.makedirs(proj)
        self.path = os.path.join(proj, 's.jsonl')
        with open(self.path, 'w') as fh:
            for rec in FIXTURE:
                fh.write(json.dumps(rec) + '\n')

    def tearDown(self):
        shutil.rmtree(self.root)

    def test_burner_pattern_matches_variants_only(self):
        self.assertTrue(cc.is_burner(BURN))
        self.assertTrue(cc.is_burner("timeout 60 sh -c 'while :; do :; done'"))
        self.assertFalse(cc.is_burner('timeout 150 npm test'))

    def test_virtual_and_burner_results_are_not_errors(self):
        s = cc.parse_session(self.path)
        self.assertEqual(s['virt'], 3)      # repl_1 (isVirtual), repl_2 (isVirtual), repl_3 (id prefix)
        self.assertEqual(s['burner'], 1)    # toolu_burn only
        self.assertEqual(s['res'], 4)       # real results: read, burn, t124, fail
        self.assertEqual(s['err'], 3)       # real Read miss, non-burner 124, plain failure
        self.assertEqual(s['read_miss'], 1)  # the real Read miss still counts

    def test_error_rate_leaves_virtual_results_out_of_denominator(self):
        s = cc.parse_session(self.path)
        r = cc.summ([s])
        self.assertEqual(r['err_pct'], 75.0)
        self.assertEqual(r['err_pct_no_read_miss'], 50.0)
        self.assertEqual(r['virtual'], 3)
        self.assertEqual(r['burner'], 1)

    def kind_for(self, cwd):
        recs = [dict(r, cwd=cwd) if 'cwd' in r else r for r in FIXTURE]
        with open(self.path, 'w') as fh:
            for rec in recs:
                fh.write(json.dumps(rec) + '\n')
        return cc.parse_session(self.path)['kind']

    def test_worker_cwd_named_like_the_hive_dir_is_a_worker(self):
        home = os.path.expanduser('~')
        self.assertEqual(self.kind_for(os.path.join(home, '.hive-scratch', 'x', 'HarnessAgents')), 'worker')
        self.assertEqual(self.kind_for(os.path.join(home, 'HarnessAgents')), 'boss')
        self.assertEqual(self.kind_for(os.path.join(home, 'elsewhere')), 'other')


if __name__ == '__main__':
    unittest.main()
