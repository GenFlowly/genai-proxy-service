"""The harness's sidecar ends with the test process, however that one ends."""
import os
import signal
import subprocess
import sys
import time
import unittest

from hosts.mac.tests.harness import ROOT, Sidecar, cleanup, short_dir

STARTS_ONE = """
import sys, time
from pathlib import Path
from hosts.mac.tests.harness import Sidecar
sidecar = Sidecar(Path(sys.argv[1]))
sidecar.start()
print(sidecar.proc.pid, flush=True)
time.sleep(600)
"""


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class SidecarsEndTest(unittest.TestCase):
    def setUp(self):
        self.base = short_dir("hrn")
        self.addCleanup(cleanup, self.base)

    def assert_gone(self, pid: int) -> None:
        deadline = time.time() + 15
        while _alive(pid) and time.time() < deadline:
            time.sleep(0.05)
        if _alive(pid):
            os.killpg(pid, signal.SIGKILL)
            self.fail("the sidecar outlived the test process")

    def test_a_sidecar_ends_when_its_test_process_is_killed(self):
        for how in (signal.SIGTERM, signal.SIGKILL):
            with self.subTest(how.name):
                tests = subprocess.Popen([sys.executable, "-c", STARTS_ONE, str(self.base)], cwd=str(ROOT), stdout=subprocess.PIPE, text=True)
                self.addCleanup(tests.stdout.close)
                sidecar = int(tests.stdout.readline())
                self.assertTrue(_alive(sidecar))
                tests.send_signal(how)
                tests.wait(15)
                self.assert_gone(sidecar)

    def test_nothing_of_a_stopped_or_crashed_sidecar_stays(self):
        sidecar = Sidecar(self.base)
        self.addCleanup(sidecar.stop)
        groups = []
        sidecar.start()
        groups.append(sidecar.proc.pid)
        sidecar.kill9()
        sidecar.start()
        groups.append(sidecar.proc.pid)
        sidecar.stop()
        for group in groups:
            with self.assertRaises(ProcessLookupError):
                os.killpg(group, 0)


if __name__ == "__main__":
    unittest.main()
