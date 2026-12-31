import os
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "tools" / "testing"))
import offline  # noqa: E402,F401  first: what is imported after it may make a client

# tiktoken's own cache on this machine: a test that needs it would pass here and fail where it is empty.
os.environ["TIKTOKEN_CACHE_DIR"] = os.path.join(os.devnull, "tiktoken")
