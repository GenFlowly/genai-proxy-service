"""The Mac host's suite: runs on macOS with the Mac tree, no docker.

  .venv-mac/bin/python -m unittest discover -s hosts/mac/tests -t .

The sidecar runs as a real process (python -m hosts.mac) against a fake
Electron host socket (harness.FakeHost)."""
import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[4] / "tools" / "testing"))
import offline  # noqa: E402,F401  first: what is imported after it may make a client

# tiktoken's own cache on this machine: a test that needs it would pass here and fail where it is empty.
os.environ["TIKTOKEN_CACHE_DIR"] = os.path.join(os.devnull, "tiktoken")

from hosts.mac.tests import loop_writes  # noqa: E402  before anything opens a database

loop_writes.watch_tests()

import engine  # noqa: F401,E402
