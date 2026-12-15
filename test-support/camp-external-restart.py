"""Real process and file fixtures for the external Linux restart command."""

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


COMMAND = Path("tools/camp-restart").resolve()
CLI = runpy.run_path(str(COMMAND))["main"].__globals__
SHA = "a" * 40
TOKEN = "b" * 32


class ExternalRestartTest(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.home = Path(self.scratch.name)
        self.install = self.home / ".local/share/pokecamp"
        self.builds = self.install / "builds"
        self.builds.mkdir(parents=True)
        self.image = self.builds / f"PokeCamp-{SHA}.AppImage"
        (self.install / "current.AppImage").symlink_to(self.image)
        self.profile = self.home / ".config/munder-difflin"
        self.profile.mkdir(parents=True)
        (self.profile / "config.json").write_text(json.dumps({"harnessHome": str(self.home)}))
        self.log = self.home / "hive/log.jsonl"
        self.log.parent.mkdir()
        self.lock = self.profile / "SingletonLock"
        self.request = self.profile / "camp-external-restart.json"
        self.browser = self.home / "munder-difflin"
        shutil.copy("/usr/bin/sleep", self.browser)
        self.addCleanup(patch.stopall)
        patch.dict(CLI, QUIT_TIMEOUT_SEC=0.1, GROUP_EXIT_TIMEOUT_SEC=1,
                   CAMP_READY_TIMEOUT_SEC=0.3, PROBE_TIMEOUT_SEC=0.2, POLL_SEC=0.01).start()

    def fixture_browser(self, dedicated_group, seconds="30"):
        child = subprocess.Popen([self.browser, seconds], start_new_session=dedicated_group,
                                 env=dict(os.environ, APPIMAGE=str(self.image)))

        def reap():
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=2)

        self.addCleanup(reap)
        self.lock.symlink_to(f"{socket.gethostname()}-{child.pid}")
        return child

    def test_renderer_and_main_do_not_answer(self):
        browser = self.fixture_browser(dedicated_group=True)
        self.assertEqual(CLI["running_camp"](self.lock, self.builds), (browser.pid, browser.pid))
        start = time.monotonic()
        CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        self.assertLess(time.monotonic() - start, 1.5)
        self.assertEqual(browser.wait(timeout=1), -9)
        self.assertEqual(json.loads(self.request.read_text()), {"pid": browser.pid, "token": TOKEN})

    def test_draining_camp_is_given_its_drain_cap(self):
        browser = self.fixture_browser(dedicated_group=True, seconds="0.6")
        self.log.write_text(json.dumps({"kind": "external-restart-drain", "token": TOKEN, "capMs": 5000}) + "\n")
        CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        self.assertEqual(browser.wait(timeout=1), 0)

    def test_drain_row_for_another_request_does_not_delay_the_kill(self):
        browser = self.fixture_browser(dedicated_group=True)
        self.log.write_text(json.dumps({"kind": "external-restart-drain", "token": "c" * 32, "capMs": 5000}) + "\n")
        start = time.monotonic()
        CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        self.assertLess(time.monotonic() - start, 1.5)
        self.assertEqual(browser.wait(timeout=1), -9)

    def test_failed_stop_removes_the_request(self):
        browser = self.fixture_browser(dedicated_group=True)
        with patch.dict(CLI, group_running=lambda _pgid: True):
            with self.assertRaisesRegex(RuntimeError, "survived SIGKILL"):
                CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        self.assertFalse(self.request.exists())

    def test_start_row_older_than_the_log_tail_is_found(self):
        browser = subprocess.Popen([self.browser, "30"])
        self.addCleanup(lambda: (browser.terminate(), browser.wait(timeout=2)))
        self.lock.symlink_to(f"{socket.gethostname()}-{browser.pid}")
        row = {"kind": "app-start", "sha": SHA, "externalRestartToken": TOKEN, "pid": browser.pid, "windowId": 42}
        filler = json.dumps({"kind": "noise", "pad": "x" * 200}) + "\n"
        self.log.write_text(json.dumps(row) + "\n" + filler * (3 * CLI["LOG_BLOCK_BYTES"] // len(filler) + 1))
        mapped = subprocess.CompletedProcess([], 0, "Map State: IsViewable")
        output = io.StringIO()
        with patch.dict(CLI, window_info=lambda *_: mapped), redirect_stdout(output):
            CLI["await_start"](self.log, self.lock, self.home / "unused", browser, TOKEN, SHA)
        self.assertEqual(output.getvalue(), f"up on build {SHA}\n")

    def test_refuses_to_target_the_callers_process_group(self):
        self.fixture_browser(dedicated_group=False)
        with self.assertRaisesRegex(RuntimeError, "not an isolated managed Camp"):
            CLI["running_camp"](self.lock, self.builds)

    def test_timeout_reports_stderr_and_stall_and_returns_nonzero(self):
        self.image.write_text("#!/bin/sh\nprintf 'fixture has no app-start\\n' >&2\nexec sleep 2\n")
        self.image.chmod(0o755)
        self.log.write_text('{"kind":"main-stall","what":"fixture","ms":99}\n')
        output = io.StringIO()
        real_launch = CLI["launch"]
        launched = []

        def spawn_fixture(*args):
            child = real_launch(*args)
            launched.append(child)
            return child

        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        for tool in ("git", "xwininfo"):
            command = bin_dir / tool
            command.write_text("#!/bin/sh\nexit 0\n")
            command.chmod(0o755)
        scope = bin_dir / "systemd-run"  # the fixture has no user bus; a scope execs its command in place
        scope.write_text('#!/bin/sh\nshift 4\nexec "$@"\n')
        scope.chmod(0o755)
        with patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(self.profile.parent),
                        PATH=f"{bin_dir}:{os.environ['PATH']}"), patch.object(sys, "argv", [str(COMMAND)]), \
                patch.dict(CLI, launch=spawn_fixture), redirect_stderr(output):
            try:
                self.assertEqual(CLI["main"](), 1)
            finally:
                for child in launched:
                    child.terminate()
                    child.wait(timeout=2)
        self.assertIn("timed out", output.getvalue())
        self.assertIn("fixture has no app-start", output.getvalue())
        self.assertIn('last main-stall: {"kind": "main-stall", "what": "fixture", "ms": 99}', output.getvalue())

    def test_retry_without_a_running_camp_reuses_the_pending_token(self):
        self.request.write_text(json.dumps({"pid": 99999, "token": TOKEN}))
        self.image.write_text("#!/bin/sh\nexit 0\n")
        self.image.chmod(0o755)
        tokens = []
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        for tool in ("git", "xwininfo"):
            (bin_dir / tool).write_text("#!/bin/sh\nexit 0\n")
            (bin_dir / tool).chmod(0o755)
        with patch.dict(os.environ, HOME=str(self.home), PATH=f"{bin_dir}:{os.environ['PATH']}"), \
                patch.dict(CLI, launch=lambda l, r, token, s: tokens.append(token) or subprocess.Popen(["true"]),
                           await_start=lambda *a: None):
            CLI["restart"](self.install, self.profile, Path("."))
        self.assertEqual(tokens, [TOKEN])

    def test_launch_enters_the_camp_ui_slice_in_its_own_group(self):
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        record = self.home / "argv"
        group = self.home / "group"  # the fake records its own pid, pgid and sid while it is still alive
        (bin_dir / "systemd-run").write_text(
            f'#!/bin/sh\nprintf "%s\\n" "$@" > {record}\n'
            f'echo $$ $(cut -d" " -f5,6 /proc/$$/stat) > {group}\n')
        (bin_dir / "systemd-run").chmod(0o755)
        stderr = (self.home / "err").open("wb")
        self.addCleanup(stderr.close)
        with patch.dict(os.environ, HOME=str(self.home), PATH=f"{bin_dir}:{os.environ['PATH']}"):
            child = CLI["launch"](Path("/the/app"), Path("/repo"), TOKEN, stderr)
        child.wait(timeout=2)
        self.assertEqual(record.read_text().split(), ["--user", "--scope", "--slice=camp-ui.slice", "-q",
                                                      "/the/app", f"--camp-external-restart={TOKEN}"])
        pid, pgid, sid = (int(field) for field in group.read_text().split())
        self.assertEqual(pid, child.pid)
        self.assertEqual((pgid, sid), (child.pid, child.pid))
        self.assertNotEqual(pgid, os.getpgrp())

    def test_expected_app_start_waits_for_mapping(self):
        browser = self.fixture_browser(dedicated_group=True)
        row = {"kind": "app-start", "pid": browser.pid, "sha": SHA, "windowId": 42}
        self.log.write_text("\n".join(json.dumps(event) for event in (
            dict(row, externalRestartToken="stale", windowId=12),
            dict(row, externalRestartToken=TOKEN, sha="wrong", windowId=34),
            dict(row, externalRestartToken=TOKEN),
        )) + "\n")
        unmapped = subprocess.CompletedProcess([], 0, "Map State: IsUnMapped")
        mapped = subprocess.CompletedProcess([], 0, "Map State: IsViewable")
        output = io.StringIO()
        with patch.dict(CLI), redirect_stdout(output):
            probes = unittest.mock.Mock(side_effect=[unmapped, mapped])
            CLI["window_info"] = probes
            CLI["await_start"](self.log, self.lock, self.home / "unused", browser, TOKEN, SHA)
        self.assertEqual(output.getvalue(), f"up on build {SHA}\n")
        self.assertEqual([call.args[0] for call in probes.call_args_list], [42, 42])


if __name__ == "__main__":
    unittest.main()
