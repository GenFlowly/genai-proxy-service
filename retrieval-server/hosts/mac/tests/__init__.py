"""The Mac host's suite: runs on macOS with the Mac tree, no docker.

  .venv-mac/bin/python -m unittest discover -s hosts/mac/tests -t .

The sidecar runs as a real process (python -m hosts.mac) against a fake
Electron host socket (harness.FakeHost)."""
import engine  # noqa: F401,E402
