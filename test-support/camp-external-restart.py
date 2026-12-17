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
        # Only the quit wait is short on purpose. The other bounds are ceilings the passing paths never
        # reach, so a loaded machine cannot turn a pass into a miss; the one test that needs the ready
        # wait to expire shortens it itself.
        patch.dict(CLI, QUIT_TIMEOUT_SEC=0.1, GROUP_EXIT_TIMEOUT_SEC=30,
                   CAMP_READY_TIMEOUT_SEC=30, PROBE_TIMEOUT_SEC=30, POLL_SEC=0.01).start()

    def stop_camp_output(self, browser, on_line=None):
        """Run stop_camp, return what it printed; on_line sees each printed line as it happens."""
        seen = []

        class Out:
            def write(self, text):
                seen.append(text)
                if on_line and text.strip():
                    on_line(text)

            def flush(self):
                pass

        with redirect_stdout(Out()):
            CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        return "".join(seen)

    def fixture_browser(self, dedicated_group, seconds="30"):
        child = subprocess.Popen([self.browser, seconds], start_new_session=dedicated_group,
                                 env=dict(os.environ, APPIMAGE=str(self.image)))

        def reap():
            if child.poll() is None:
                child.terminate()
            child.wait()

        self.addCleanup(reap)
        self.lock.symlink_to(f"{socket.gethostname()}-{child.pid}")
        return child

    def test_renderer_and_main_do_not_answer(self):
        browser = self.fixture_browser(dedicated_group=True)
        self.assertEqual(CLI["running_camp"](self.lock, self.builds), (browser.pid, browser.pid))
        self.assertEqual(self.stop_camp_output(browser), "")
        self.assertEqual(browser.wait(), -9)
        self.assertEqual(json.loads(self.request.read_text()), {"pid": browser.pid, "token": TOKEN})

    def test_draining_camp_is_given_its_drain_cap(self):
        browser = self.fixture_browser(dedicated_group=True)
        self.log.write_text(json.dumps({"kind": "external-restart-drain", "token": TOKEN, "capMs": 5000}) + "\n")
        # The browser ends on its own (SIGTERM, not stop_camp's SIGKILL) once stop_camp says it is waiting.
        output = self.stop_camp_output(browser, lambda _: browser.terminate())
        self.assertIn("Camp is waiting for its batch gate", output)
        self.assertEqual(browser.wait(), -15)

    def test_drain_row_for_another_request_does_not_delay_the_kill(self):
        browser = self.fixture_browser(dedicated_group=True)
        self.log.write_text(json.dumps({"kind": "external-restart-drain", "token": "c" * 32, "capMs": 5000}) + "\n")
        self.assertEqual(self.stop_camp_output(browser), "")
        self.assertEqual(browser.wait(), -9)

    def test_failed_stop_removes_the_request(self):
        browser = self.fixture_browser(dedicated_group=True)
        with patch.dict(CLI, group_running=lambda _pgid: True, GROUP_EXIT_TIMEOUT_SEC=0.05):
            with self.assertRaisesRegex(RuntimeError, "survived SIGKILL"):
                CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        self.assertFalse(self.request.exists())

    def test_start_row_older_than_the_log_tail_is_found(self):
        browser = subprocess.Popen([self.browser, "30"])
        self.addCleanup(lambda: (browser.terminate(), browser.wait()))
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

    def fake_proc(self, deleted=False, fd_name=None, runtime_pid=None):
        root = self.home / "fakeproc"
        proc = root / "proc"
        mount = self.home / ".mount_PokeCamp1"
        pid = 4242424
        pgid = pid
        for p in (pid,):
            d = proc / str(p)
            (d / "fd").mkdir(parents=True)
            (d / "environ").write_bytes(b"\0" * 64)
            (d / "stat").write_text(f"{p} (poke-camp) S 1 {pgid} {pgid} 0 0\n")
            (d / "exe").symlink_to(mount / "poke-camp")
        holder = proc / str(runtime_pid or pid)
        if runtime_pid:
            (holder / "fd").mkdir(parents=True)
            (holder / "stat").write_text(f"{runtime_pid} (current.AppImag) S 1 {runtime_pid} {runtime_pid} 0 0\n")
        (holder / "fd/3").symlink_to(str(self.builds / (fd_name or self.image.name)) + (" (deleted)" if deleted else ""))
        (proc / "mounts").write_text(f"PokeCamp-{SHA}.AppImage {mount} fuse.PokeCamp-{SHA}.AppImage rw 0 0\n")
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        if self.lock.is_symlink():
            self.lock.unlink()
        self.lock.symlink_to(f"{socket.gethostname()}-{pid}")
        return proc, pid

    def test_zeroed_environ_resolves_image_from_mount_and_runtime_fd(self):
        proc, pid = self.fake_proc()
        with patch.dict(CLI, {"PROC": proc}), patch("os.getpgrp", return_value=1234):
            self.assertEqual(CLI["running_camp"](self.lock, self.builds), (pid, pid))

    def test_zeroed_environ_accepts_pruned_build(self):
        proc, pid = self.fake_proc(deleted=True)
        with patch.dict(CLI, {"PROC": proc}), patch("os.getpgrp", return_value=1234):
            self.assertEqual(CLI["running_camp"](self.lock, self.builds), (pid, pid))

    def test_zeroed_environ_finds_runtime_in_its_own_session(self):
        proc, pid = self.fake_proc(deleted=True, runtime_pid=4242427)
        with patch.dict(CLI, {"PROC": proc}), patch("os.getpgrp", return_value=1234):
            self.assertEqual(CLI["running_camp"](self.lock, self.builds), (pid, pid))

    def test_zeroed_environ_refuses_runtime_fd_naming_another_build(self):
        proc, _ = self.fake_proc(fd_name=f"PokeCamp-{'c' * 40}.AppImage")
        with patch.dict(CLI, {"PROC": proc}), patch("os.getpgrp", return_value=1234):
            with self.assertRaisesRegex(RuntimeError, "not an isolated managed Camp"):
                CLI["running_camp"](self.lock, self.builds)

    def test_timeout_reports_stderr_and_stall_and_returns_nonzero(self):
        self.image.write_text("#!/bin/sh\nprintf 'fixture has no app-start\\n' >&2\nexec sleep 30\n")
        self.image.chmod(0o755)
        self.log.write_text('{"kind":"main-stall","what":"fixture","ms":99}\n')
        output = io.StringIO()
        real_launch = CLI["launch"]
        launched = []

        def spawn_fixture(*args):
            child = real_launch(*args)
            launched.append(child)
            stderr_path = Path(args[3].name)  # the expiry below must not race the shell's first write
            while "fixture has no app-start" not in stderr_path.read_text():
                self.assertIsNone(child.poll())
                time.sleep(CLI["POLL_SEC"])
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
                patch.dict(CLI, launch=spawn_fixture, CAMP_READY_TIMEOUT_SEC=0.3), redirect_stderr(output):
            try:
                self.assertEqual(CLI["main"](), 1)
            finally:
                for child in launched:
                    child.terminate()
                    child.wait()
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
        child.wait()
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
