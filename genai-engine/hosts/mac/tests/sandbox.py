"""The Seatbelt profile the app gives the sidecar, for these tests: every sidecar
process runs under it (harness.Sidecar), and every test_sync*.py module as a
whole, in a process of its own (`load_tests = whole_module(__name__)`). So code
that opens a connection of its own fails here as it does in the app (UA-829).

The profile is fixtures/sidecar.sb, which the desktop suite holds to
desktop-app/src/engine/sandbox.ts; its folders are named there, and filled in
here.
"""
import json
import os
import re
import socket
import subprocess
import sys
import unittest
from pathlib import Path

SANDBOX_EXEC = "/usr/bin/sandbox-exec"
PROFILE = Path(__file__).parent / "fixtures" / "sidecar.sb"
ROOT = Path(__file__).resolve().parents[3]
# Set in a process that runs under the profile: what it starts is under it too, and can't be wrapped again.
INSIDE = "ENGINE_TEST_IN_SANDBOX"
MODULE_TIMEOUT_S = 900
# The end of a unittest run that passed: "Ran 12 tests in 1.234s", then "OK" or "OK (skipped=3)".
PASSED = re.compile(r"^(Ran (\d+) tests? in \S+)$[\s\S]*?^(OK(?: \(.*\))?)$", re.M)


def profile(*, engine, data, models, sockets) -> str:
    folders = {"/__HOME__": Path.home(), "/__ENGINE__": engine, "/__DATA__": data, "/__MODELS__": models, "/__SOCKETS__": sockets}
    lines = []
    for line in PROFILE.read_text().splitlines():
        for name, folder in folders.items():
            path = os.path.realpath(folder)
            path = re.sub(r'([\\^$.*+?()\[\]{}|"#])', r"\\\1", path) if "(regex " in line else json.dumps(path)[1:-1]
            line = line.replace(name, path)
        lines.append(line)
    return "\n".join(lines) + "\n"


def result(output: str) -> tuple[str, int]:
    """What a unittest run that passed says at its end, and how many tests ran without the skipped ones; ("", 0) when it says nothing."""
    ends = PASSED.findall(output)
    if not ends:
        return "", 0
    ran, count, ok = ends[-1]
    skipped = re.search(r"skipped=(\d+)", ok)
    return f"{ran}, {ok}", int(count) - (int(skipped.group(1)) if skipped else 0)


def command(args: list[str], **folders) -> list[str]:
    return list(args) if os.environ.get(INSIDE) else [SANDBOX_EXEC, "-p", profile(**folders), *args]


class SandboxHolds(unittest.TestCase):
    """Run with each module, so a profile that shuts nothing fails here and not in a release."""

    def test_no_tcp_connection_opens_from_here(self):
        with self.assertRaises(PermissionError):
            socket.create_connection(("127.0.0.1", 9), timeout=5)


class _Module(unittest.TestCase):
    """A module as one test. The run that holds it counts one, so this one says what the module's own run counted
    ([SandboxHolds] among them), and fails when nothing but [SandboxHolds] ran."""

    def __init__(self, name: str):
        super().__init__("in_the_sandbox")
        self.name = name

    def id(self) -> str:
        return f"{self.name} in the sidecar's sandbox"

    __str__ = id

    def in_the_sandbox(self):
        from hosts.mac.tests.harness import cleanup, short_dir

        base = Path(os.path.realpath(short_dir("sbx")))
        self.addCleanup(cleanup, base)
        data, sockets = base / "data", base / "s"
        (data / "tmp").mkdir(parents=True)
        sockets.mkdir()
        env = {**os.environ, INSIDE: "1", "TMPDIR": str(data / "tmp"), "ENGINE_TEST_TMP": str(sockets),
               "PYTHONPYCACHEPREFIX": str(data / "pycache")}
        done = subprocess.run(command([sys.executable, "-m", "unittest", self.name], engine=ROOT, data=data, models=base / "models",
                                      sockets=sockets),
                              cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=MODULE_TIMEOUT_S)
        if done.returncode != 0:
            self.fail(f"{done.stdout[-2000:]}\n{done.stderr[-12000:]}")
        said, ran = result(done.stderr)
        print(f"\n{self.name} in the sandbox: {said or 'no result'}", file=sys.stderr, flush=True)
        self.assertGreater(ran, 1, f"no test of {self.name} ran: {said or done.stderr[-2000:]}")


def whole_module(name: str):
    """A module's `load_tests`: its tests, under the profile."""

    def load_tests(loader, tests, pattern):
        if os.environ.get(INSIDE):
            tests.addTests(loader.loadTestsFromTestCase(SandboxHolds))
            return tests
        return unittest.TestSuite([_Module(name)])

    return load_tests
