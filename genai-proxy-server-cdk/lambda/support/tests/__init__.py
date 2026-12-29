import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[4] / "tools" / "testing"))
import offline  # noqa: E402,F401  first: what is imported after it may make a client
