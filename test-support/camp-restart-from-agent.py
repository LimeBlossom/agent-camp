"""Runs the real tools/camp-restart main() against a fixture Camp. Only the desktop and the process scan are faked.

FIXTURE names the folder: proc/self/cgroup (what this process claims to run in), old.pid (the running fixture Camp).
Also stands in for the tool itself (SELF), so the second start runs through here too and records what it was given.
"""

import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

FIXTURE = Path(os.environ["FIXTURE"])
COMMAND = Path(__file__).resolve().parent.parent / "tools" / "camp-restart"
CLI = runpy.run_path(str(COMMAND))["main"].__globals__


def running_camp(*_):
    pid = int((FIXTURE / "old.pid").read_text())
    return (pid, pid) if CLI["group_running"](pid) else None


def leave_agent(argv, real=CLI["leave_agent"]):
    # Only the question which scope this runs in is answered by the fixture; the fixture Camp is a real process.
    CLI["PROC"] = FIXTURE / "proc"
    try:
        return real(argv)
    finally:
        CLI["PROC"] = Path("/proc")


if "AGENT_ID" not in os.environ:
    (FIXTURE / "second.json").write_text(json.dumps({"env": dict(os.environ), "pgid": os.getpgrp(), "sid": os.getsid(0)}))
CLI.update(leave_agent=leave_agent, SELF=Path(__file__).resolve(), POLL_SEC=0.01, QUIT_TIMEOUT_SEC=30, PROBE_TIMEOUT_SEC=30,
           window_info=lambda *_: subprocess.CompletedProcess([], 0, ""), running_camp=running_camp,
           await_start=lambda _log, _lock, _err, child, *_: child.wait())
sys.argv = [str(COMMAND), *sys.argv[1:]]
sys.exit(CLI["main"]())
