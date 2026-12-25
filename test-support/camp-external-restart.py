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
        # main() starts itself again outside an agent's session; this suite is often run from one.
        patch.dict(os.environ).start()
        for key in CLI["AGENT_ENV"]:
            os.environ.pop(key, None)
        # Every bound is a ceiling the passing paths never reach, so a loaded machine cannot turn a pass
        # into a miss. A test that needs a wait to expire sets it to 0: wait_until then expires without
        # running a single check, whatever the scheduler does.
        patch.dict(CLI, QUIT_TIMEOUT_SEC=30, GROUP_EXIT_TIMEOUT_SEC=30,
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

        with redirect_stdout(Out()), patch.dict(CLI, QUIT_TIMEOUT_SEC=0):  # the first wait expires unchecked
            CLI["stop_camp"](self.request, browser.pid, browser.pid, TOKEN, self.log)
        return "".join(seen)

    def await_exec(self, child):
        """Popen returns while the exec is still finishing: /proc/<pid>/environ reads empty until it is done."""
        environ = Path("/proc") / str(child.pid) / "environ"
        landed = lambda _left: b"APPIMAGE=" in environ.read_bytes()
        self.assertTrue(CLI["wait_until"](landed, 30), "the fixture browser never finished its exec")

    def fixture_browser(self, dedicated_group, seconds="30"):
        child = subprocess.Popen([self.browser, seconds], start_new_session=dedicated_group,
                                 env=dict(os.environ, APPIMAGE=str(self.image)))

        def reap():
            if child.poll() is None:
                child.terminate()
            child.wait()

        self.addCleanup(reap)
        self.await_exec(child)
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

    def test_zero_budget_wait_expires_without_running_the_check(self):
        # The deflaked tests lean on this: a 0 budget leaves nothing for the scheduler to decide, while any
        # positive budget runs the check at least once and so races the process under test.
        calls = []
        self.assertFalse(CLI["wait_until"](lambda _left: calls.append(1) or True, 0))
        self.assertEqual(calls, [])
        self.assertTrue(CLI["wait_until"](lambda _left: calls.append(1) or True, 30))
        self.assertEqual(calls, [1])

    def test_failed_stop_removes_the_request(self):
        browser = self.fixture_browser(dedicated_group=True)
        with patch.dict(CLI, group_running=lambda _pgid: True, GROUP_EXIT_TIMEOUT_SEC=0, QUIT_TIMEOUT_SEC=0):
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
            written = lambda _left: "fixture has no app-start" in stderr_path.read_text() or child.poll() is not None
            self.assertTrue(CLI["wait_until"](written, 30), "the fixture shell never wrote to stderr")
            self.assertIsNone(child.poll())
            return child

        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        for tool in ("git", "xwininfo"):
            command = bin_dir / tool
            command.write_text("#!/bin/sh\nexit 0\n")
            command.chmod(0o755)
        scope = bin_dir / "systemd-run"  # the fixture has no user bus; a scope execs its command in place
        scope.write_text('#!/bin/sh\nshift 5\nexec "$@"\n')
        scope.chmod(0o755)
        with patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(self.profile.parent),
                        PATH=f"{bin_dir}:{os.environ['PATH']}"), patch.object(sys, "argv", [str(COMMAND)]), \
                patch.dict(CLI, launch=spawn_fixture, CAMP_READY_TIMEOUT_SEC=0), redirect_stderr(output):
            try:
                self.assertEqual(CLI["main"](), 1)
            finally:
                for child in launched:
                    child.terminate()
                    child.wait()
        self.assertIn("timed out", output.getvalue())
        self.assertIn("fixture has no app-start", output.getvalue())
        self.assertIn('last main-stall: {"kind": "main-stall", "what": "fixture", "ms": 99}', output.getvalue())

    def test_the_profile_is_the_old_folder_when_it_exists_else_camp(self):
        config = self.home / "xdg"
        config.mkdir()
        profiles = []

        def record(_install, profile, _repo):
            profiles.append(profile)

        with patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(config)), \
                patch.object(sys, "argv", [str(COMMAND)]), patch.dict(CLI, restart=record):
            self.assertEqual(CLI["main"](), 0)
            (config / "munder-difflin").mkdir()
            self.assertEqual(CLI["main"](), 0)
        self.assertEqual(profiles, [config / "Camp", config / "munder-difflin"])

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
                patch.dict(CLI, launch=lambda l, r, token, s, _scoped: tokens.append(token) or subprocess.Popen(["true"]),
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
                                                      "--property=OOMPolicy=continue", "/the/app", f"--camp-external-restart={TOKEN}"])
        pid, pgid, sid = (int(field) for field in group.read_text().split())
        self.assertEqual(pid, child.pid)
        self.assertEqual((pgid, sid), (child.pid, child.pid))
        self.assertNotEqual(pgid, os.getpgrp())

    def leave_agent(self, scope, systemd_run=None):
        """Run leave_agent as an agent's shell would, from the given cgroup scope. Returns (code, second start or None, stderr)."""
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        if systemd_run:
            (bin_dir / "systemd-run").write_text(f"#!/bin/sh\n{systemd_run}\n")
            (bin_dir / "systemd-run").chmod(0o755)
        proc = self.home / "proc"
        (proc / "self").mkdir(parents=True)
        (proc / "self/cgroup").write_text(f"0::/user.slice/user-1000.slice/user@1000.service/{scope}\n")
        record = self.home / "second.json"
        again = self.home / "again.py"
        again.write_text("import json, os, sys\n"
                         f"open({str(record)!r}, 'w').write(json.dumps([dict(os.environ), os.getpgrp(), os.getsid(0), sys.argv[1:]]))\n"
                         "sys.exit(5)\n")
        env = dict(HOME=str(self.home), PATH=str(bin_dir), AGENT_ID="tepig", HIVE_ROOT="/hive", AGENT_DIR="/hive/agents/tepig")
        error = io.StringIO()
        with patch.dict(os.environ, env, clear=True), patch.dict(CLI, PROC=proc, SELF=again), redirect_stderr(error):
            code = CLI["leave_agent"]([])
        return code, json.loads(record.read_text()) if record.exists() else None, error.getvalue()

    RUN_REST = 'echo "$@" > "$HOME/moved"; while [ "${1#-}" != "$1" ]; do if [ "$1" = -- ]; then shift; break; fi; shift; done; exec "$@"'

    def assert_free_of_the_agent(self, second):
        env, pgid, sid, _ = second
        self.assertFalse({"AGENT_ID", "HIVE_ROOT", "AGENT_DIR"} & env.keys(), "the next Camp's sweep would match it")
        self.assertNotEqual(pgid, os.getpgrp(), "Camp ends the agent's group when it quits")
        self.assertNotEqual(sid, os.getsid(0))

    def test_from_a_bound_agent_the_restart_moves_to_the_ui_slice(self):
        code, second, _ = self.leave_agent("agents.slice/camp-agent-tepig-1-1.scope", self.RUN_REST)
        self.assertEqual(code, 5, "the second start's own exit code")
        self.assert_free_of_the_agent(second)
        self.assertIn("--slice=camp-ui.slice", (self.home / "moved").read_text())

    def test_from_an_agent_without_systemd_the_restart_still_runs(self):
        code, second, _ = self.leave_agent("app.slice/terminal.scope")
        self.assertEqual(code, 5)
        self.assert_free_of_the_agent(second)

    def test_a_failed_move_out_of_an_unbound_scope_falls_back(self):
        code, second, _ = self.leave_agent("agents.slice/run-u7.scope", "exit 1")
        self.assertEqual(code, 5)
        self.assert_free_of_the_agent(second)

    def test_a_failed_move_out_of_a_bound_scope_refuses_before_the_quit(self):
        code, second, error = self.leave_agent("agents.slice/camp-agent-tepig-1-1.scope", "echo no bus >&2; exit 1")
        self.assertNotIn(code, (0, None))
        self.assertIsNone(second, "the lifeline would end it halfway and leave Camp down")
        self.assertIn("camp-restart:", error)

    def test_a_person_at_a_terminal_restarts_in_place(self):
        with patch.dict(os.environ):
            for key in ("AGENT_ID", "HIVE_ROOT", "AGENT_DIR"):
                os.environ.pop(key, None)
            self.assertIsNone(CLI["leave_agent"]([]))

    def test_nothing_is_asked_to_quit_when_the_second_start_took_over(self):
        restarts = []
        with patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(self.profile.parent)), \
                patch.object(sys, "argv", [str(COMMAND)]), \
                patch.dict(CLI, leave_agent=lambda _argv: 7, restart=lambda *a, **k: restarts.append(a)):
            self.assertEqual(CLI["main"](), 7)
        self.assertEqual(restarts, [])

    def test_launch_without_systemd_starts_camp_directly(self):
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        record = self.home / "argv"
        launcher = self.home / "launcher"
        launcher.write_text(f'#!/bin/sh\necho "$@" > {record}\n')
        launcher.chmod(0o755)
        stderr = (self.home / "err").open("wb")
        self.addCleanup(stderr.close)
        with patch.dict(os.environ, HOME=str(self.home), PATH=str(bin_dir)):
            CLI["launch"](launcher, Path("/repo"), TOKEN, stderr).wait()
        self.assertEqual(record.read_text().split(), [f"--camp-external-restart={TOKEN}"])

    def guard(self, browser, offset, end, starts=lambda **_: None, desktop=0):
        """Run after_crash against a fixture Camp; end(browser) runs once the guard waits on it. Returns (code, starts)."""
        calls, notices = [], []

        def restart(_install, _profile, _repo, crashed=None):
            calls.append(crashed)
            starts(crashed=crashed)

        def wait(fds, *_rest):
            end(browser)
            browser.wait()
            return real_select(fds, [], [])

        real_select = CLI["select"].select
        with patch.dict(CLI, restart=restart, notify=lambda *a: notices.append(a),
                        window_info=lambda *_: subprocess.CompletedProcess([], desktop)), \
                patch.object(CLI["select"], "select", wait), redirect_stdout(io.StringIO()):
            code = CLI["after_crash"](browser.pid, offset, self.install, self.profile, Path("."))
        self.notices = notices
        return code, calls

    def quit_row(self, via="close"):
        with self.log.open("a") as log:
            log.write(json.dumps({"kind": "camp-quit", "via": via}) + "\n")

    def test_a_crashed_camp_is_started_again(self):
        self.quit_row("restart")  # the previous Camp's quit, before this one's offset
        browser = self.fixture_browser(dedicated_group=True)
        code, calls = self.guard(browser, self.log.stat().st_size, lambda child: child.kill())
        self.assertEqual((code, calls), (0, [browser.pid]))
        self.assertEqual(len(self.notices), 1)

    def test_an_intended_quit_stays_quit(self):
        self.log.write_text("")
        browser = self.fixture_browser(dedicated_group=True)

        def close(child):
            self.quit_row()
            child.kill()  # the quit watchdog ends a teardown that hangs: still an intended quit

        self.assertEqual(self.guard(browser, 0, close), (0, []))
        self.assertEqual(self.notices, [])

    def test_logging_out_does_not_start_camp_again(self):
        self.log.write_text("")
        browser = self.fixture_browser(dedicated_group=True)
        self.assertEqual(self.guard(browser, 0, lambda child: child.kill(), desktop=1), (0, []))
        self.assertEqual(self.notices, [])

    def test_a_crash_leaves_a_replacement_that_is_already_up_alone(self):
        self.log.write_text("")
        browser = self.fixture_browser(dedicated_group=True)

        def replaced(child):
            child.kill()
            child.wait()
            self.lock.unlink()
            replacements.append(self.fixture_browser(dedicated_group=True))

        replacements = []
        self.assertEqual(self.guard(browser, 0, replaced), (0, []))

    def test_a_crash_loop_stops_and_files_a_card(self):
        self.log.write_text("")
        browser = self.fixture_browser(dedicated_group=True)

        def fail(**_):
            raise RuntimeError("fixture build does not start")

        code, calls = self.guard(browser, 0, lambda child: child.kill(), fail)
        self.assertEqual((code, len(calls)), (1, CLI["CRASH_LIMIT"]))
        [drop] = (self.log.parent / "camp-failures").glob("*.json")
        self.assertIn("fixture build does not start", json.loads(drop.read_text())["body"])
        self.assertEqual([n[2] for n in self.notices], ["critical"])

    def test_old_crashes_do_not_use_up_the_limit(self):
        state = self.install / "crash-restarts.json"
        now = 1_000_000
        state.write_text(json.dumps([now - CLI["CRASH_WINDOW_SEC"] - 1] * CLI["CRASH_LIMIT"]))
        self.assertTrue(CLI["take_crash_slot"](state, now))
        self.assertEqual(json.loads(state.read_text()), [now])

    def test_a_pid_that_is_not_the_managed_camp_is_not_guarded(self):
        self.log.write_text("")
        with redirect_stdout(io.StringIO()):
            self.assertEqual(CLI["after_crash"](os.getpid(), 0, self.install, self.profile, Path(".")), 0)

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
